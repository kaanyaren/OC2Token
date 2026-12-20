import {
  DomainError,
  isCancellationError,
  type CollectionRequest,
  type CollectionResult,
  type Coverage,
  type OpenCodeProject,
  type OpenCodeSessionStats,
  type OpenCodeTransport,
  type RangeProjectSplits,
  type RangeTrends,
  type StatsTrendCache,
  type UsageBreakdown,
  type UsageBucket,
  type UsageSource,
  type UsageTotals,
  type UsageWindowKind,
  type UsageBreakdownsByWindow,
  TWO_HOUR_RANGE_BUCKET_MS,
  createUsageTrendBuckets,
  type UsageTrendBucket,
  type UsageTrendsByWindow,
} from "../domain/index.js";
import type { StatsRequestOptions } from "./transport.js";
import { isStatsRangeMismatch } from "./transport.js";
import { costForTokens, pricingForModel } from "../pricing/pricing.js";

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DomainError("cancelled", "The operation was cancelled");
}

const completeStatsCoverage: Coverage = {
  complete: true,
  sessionsDiscovered: 0,
  sessionsScanned: 0,
  sessionsSkipped: 0,
  pagesRead: 0,
  jobsRetried: 0,
  provisionalMessages: 0,
  errors: [],
};

const TREND_WORKERS = 16;
const PROJECT_WORKERS = 8;
/** Cached buckets must be at least this old relative to both captures. */
const TREND_CACHE_MIN_AGE_MS = 5 * 60 * 1000;
/** Keep projects whose reported last activity is within one day of a range. */
const PROJECT_ACTIVITY_MARGIN_MS = 24 * 60 * 60 * 1000;

type Limiter = <T>(signal: AbortSignal | undefined, task: () => Promise<T>) => Promise<T>;

/**
 * Per-collect concurrency limiter. Slots are shared by every trend or project
 * task in one refresh; aborting a queued task rejects it promptly instead of
 * waiting for a slot.
 */
function createLimiter(maxConcurrent: number): Limiter {
  let active = 0;
  const waiters: Array<() => void> = [];

  return async function run<T>(
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> {
    throwIfAborted(signal);
    if (active >= maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const waiter = (): void => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new DomainError("cancelled", "The operation was cancelled"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        waiters.push(waiter);
      });
    } else {
      active += 1;
    }
    try {
      throwIfAborted(signal);
      return await task();
    } finally {
      const next = waiters.shift();
      if (next !== undefined) next();
      else active -= 1;
    }
  };
}

function estimatedBreakdownCost(
  breakdowns: ReadonlyArray<UsageBreakdown> | undefined,
): number | undefined {
  if (breakdowns === undefined) return undefined;
  let total = 0;
  let priced = 0;
  for (const breakdown of breakdowns) {
    const cost = breakdown.cost ?? (() => {
      const pricing = pricingForModel(
        breakdown.provider === undefined ? breakdown.name : `${breakdown.provider}/${breakdown.name}`,
      );
      return pricing === undefined ? undefined : costForTokens(breakdown.totals, pricing);
    })();
    if (cost === undefined) continue;
    total += cost;
    priced += 1;
  }
  return priced === 0 ? undefined : Math.round(total * 1_000_000) / 1_000_000;
}

function withStatsBreakdownCosts(
  result: Pick<OpenCodeSessionStats, "models" | "providers">,
): { models?: ReadonlyArray<UsageBreakdown>; providers?: ReadonlyArray<UsageBreakdown> } {
  const models = result.models?.map((model) => {
    if (model.cost !== undefined) return model;
    const cost = estimatedBreakdownCost([model]);
    return cost === undefined ? model : { ...model, cost };
  });
  const providerCosts = new Map<string, number>();
  for (const model of models ?? []) {
    if (model.provider === undefined || model.cost === undefined) continue;
    providerCosts.set(model.provider, (providerCosts.get(model.provider) ?? 0) + model.cost);
  }
  const providers = result.providers?.map((provider) => {
    if (provider.cost !== undefined) return provider;
    const cost = providerCosts.get(provider.name);
    return cost === undefined ? provider : { ...provider, cost: Math.round(cost * 1_000_000) / 1_000_000 };
  });
  return { models, providers };
}

interface TrendBucketCache {
  readonly cacheCapturedAtMs: number;
  readonly buckets: ReadonlyMap<string, UsageTrendBucket>;
}

interface ProjectBreakdownResult {
  readonly breakdowns: ReadonlyArray<UsageBreakdown>;
  readonly activeProjectIds: ReadonlyArray<string>;
}

/**
 * Pick the widest requested window whose past range contains every other
 * requested window's past range. Project activity in that window is a superset
 * of the narrower windows, so it can seed a safe active-project filter.
 */
function projectsActiveSince(
  projects: ReadonlyArray<OpenCodeProject>,
  fromMs: number,
): ReadonlyArray<OpenCodeProject> {
  const cutoff = fromMs - PROJECT_ACTIVITY_MARGIN_MS;
  return projects.filter(
    (project) =>
      project.lastActiveAt === undefined ||
      !Number.isFinite(project.lastActiveAt.getTime()) ||
      project.lastActiveAt.getTime() >= cutoff,
  );
}

function selectProjectDiscoveryWindow(
  windows: ReadonlyArray<CollectionRequest["windows"][number]>,
  capturedAtMs: number,
): CollectionRequest["windows"][number] | undefined {
  const past = (window: CollectionRequest["windows"][number]): { from: number; to: number } => ({
    from: window.from.getTime(),
    to: Math.min(window.to.getTime(), capturedAtMs),
  });
  const candidates = [...windows].sort((left, right) => right.to.getTime() - right.from.getTime() - (left.to.getTime() - left.from.getTime()));
  for (const candidate of candidates) {
    const candidatePast = past(candidate);
    const coversAll = windows.every((window) => {
      const windowPast = past(window);
      return windowPast.from >= candidatePast.from && windowPast.to <= candidatePast.to;
    });
    if (coversAll) return candidate;
  }
  return undefined;
}

interface TrendCacheLookup {
  readonly cacheCapturedAtMs: number;
  readonly byKind: ReadonlyMap<UsageWindowKind, ReadonlyMap<string, UsageTrendBucket>>;
  readonly range: ReadonlyMap<string, UsageTrendBucket>;
}

function trendBucketKey(from: Date, to: Date): string {
  return `${from.getTime()}:${to.getTime()}`;
}

function addTrendBuckets(
  map: Map<string, UsageTrendBucket>,
  buckets: ReadonlyArray<UsageTrendBucket> | undefined,
): void {
  if (!Array.isArray(buckets)) return;
  for (const bucket of buckets) {
    if (!(bucket.from instanceof Date) || !(bucket.to instanceof Date)) continue;
    if (!Number.isFinite(bucket.from.getTime()) || !Number.isFinite(bucket.to.getTime())) continue;
    map.set(trendBucketKey(bucket.from, bucket.to), bucket);
  }
}

function buildTrendCacheLookup(
  cache: StatsTrendCache | undefined,
  healthFingerprint: string,
  request: CollectionRequest,
): TrendCacheLookup | undefined {
  if (cache === undefined) return undefined;
  if (!(cache.capturedAt instanceof Date) || !Number.isFinite(cache.capturedAt.getTime())) return undefined;
  if (cache.fingerprint !== healthFingerprint) return undefined;
  if (cache.project !== request.project) return undefined;

  const byKind = new Map<UsageWindowKind, Map<string, UsageTrendBucket>>();
  if (cache.trendsByWindow !== undefined) {
    for (const [kind, buckets] of Object.entries(cache.trendsByWindow)) {
      const map = new Map<string, UsageTrendBucket>();
      addTrendBuckets(map, buckets);
      byKind.set(kind as UsageWindowKind, map);
    }
  }
  const range = new Map<string, UsageTrendBucket>();
  if (Array.isArray(cache.trendsByRange)) {
    for (const entry of cache.trendsByRange) {
      addTrendBuckets(range, entry.trends);
    }
  }
  return { cacheCapturedAtMs: cache.capturedAt.getTime(), byKind, range };
}

function findReusableCachedBucket(
  cache: TrendBucketCache | undefined,
  bucket: UsageBucket,
  requestCapturedAtMs: number,
): UsageTrendBucket | undefined {
  if (cache === undefined) return undefined;
  const cached = cache.buckets.get(trendBucketKey(bucket.from, bucket.to));
  if (cached === undefined) return undefined;
  const newestAllowed = Math.min(cache.cacheCapturedAtMs, requestCapturedAtMs - TREND_CACHE_MIN_AGE_MS);
  if (cached.to.getTime() > newestAllowed) return undefined;
  return cached;
}

function stripBreakdownCosts(
  breakdowns: ReadonlyArray<UsageBreakdown>,
): ReadonlyArray<UsageBreakdown> {
  return breakdowns.map(({ cost: _cost, ...rest }) => rest);
}

function reuseCachedTrendBucket(
  planned: UsageBucket,
  cached: UsageTrendBucket,
): UsageTrendBucket {
  // Strip stale costs before re-pricing so pricing updates are not lost.
  const repriced = withStatsBreakdownCosts({
    ...(cached.models === undefined ? {} : { models: stripBreakdownCosts(cached.models) }),
    ...(cached.providers === undefined ? {} : { providers: stripBreakdownCosts(cached.providers) }),
  });
  return {
    label: planned.label,
    from: new Date(planned.from.getTime()),
    to: new Date(planned.to.getTime()),
    totals: cached.totals,
    ...(repriced.models === undefined ? {} : { models: repriced.models }),
    ...(repriced.providers === undefined ? {} : { providers: repriced.providers }),
  };
}

function zeroUsageTotals(): UsageTotals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, recorded_total: 0 };
}

async function collectProjectBreakdowns(
  transport: OpenCodeTransport,
  window: CollectionRequest["windows"][number],
  projects: ReadonlyArray<OpenCodeProject>,
  limiter: Limiter,
  signal?: AbortSignal,
): Promise<ProjectBreakdownResult> {
  if (projects.length === 0) return { breakdowns: [], activeProjectIds: [] };
  const results: Array<UsageBreakdown | undefined> = new Array(projects.length);

  await Promise.all(projects.map(async (project, index) => {
    try {
      const result = await limiter(
        signal,
        () => transport.getSessionStats(window, { project: project.id, signal }),
      );
      if (result.totals.recorded_total > 0) {
        const cost = estimatedBreakdownCost(result.models);
        results[index] = {
          name: project.canonical,
          totals: result.totals,
          ...(cost === undefined ? {} : { cost }),
        };
      }
    } catch (error) {
      if (isCancellationError(error) || (error instanceof DomainError && error.code === "cancelled")) {
        throw error;
      }
      // Per-project failures are non-fatal; a single project's stats
      // must not abort the whole refresh (range mismatch, 404, etc.)
      results[index] = undefined;
    }
  }));
  throwIfAborted(signal);
  const activeProjectIds: string[] = [];
  for (let index = 0; index < projects.length; index += 1) {
    if (results[index] !== undefined) activeProjectIds.push(projects[index]!.id);
  }
  return {
    breakdowns: results
      .filter((value): value is UsageBreakdown => value !== undefined)
      .sort((a, b) => b.totals.recorded_total - a.totals.recorded_total || a.name.localeCompare(b.name)),
    activeProjectIds,
  };
}

async function collectTrendBuckets(
  transport: OpenCodeTransport,
  window: CollectionRequest["windows"][number],
  options: StatsRequestOptions,
  limiter: Limiter,
  capturedAtMs: number,
  cache: TrendBucketCache | undefined,
  bucketDurationMs?: number,
): Promise<readonly UsageTrendBucket[]> {
  const buckets = createUsageTrendBuckets(window, bucketDurationMs);
  const results: Array<UsageTrendBucket | undefined> = new Array(buckets.length);

  await Promise.all(buckets.map(async (bucket, index) => {
    throwIfAborted(options.signal);
    // Future calendar buckets have no data yet: synthesize zeros instead of
    // issuing a transport call, preserving the full bucket partition.
    if (bucket.from.getTime() >= capturedAtMs) {
      results[index] = {
        label: bucket.label,
        from: new Date(bucket.from.getTime()),
        to: new Date(bucket.to.getTime()),
        totals: zeroUsageTotals(),
      };
      return;
    }
    const cached = findReusableCachedBucket(cache, bucket, capturedAtMs);
    if (cached !== undefined) {
      results[index] = reuseCachedTrendBucket(bucket, cached);
      return;
    }
    // Retain the parent window metadata for fakes and diagnostics while
    // sending the bucket's exact range to the transport.
    const query = {
      ...window,
      from: new Date(bucket.from.getTime()),
      to: new Date(bucket.to.getTime()),
      label: bucket.label,
    };
    try {
      const result = await limiter(
        options.signal,
        () => transport.getSessionStats(query, options),
      );
      // Retain the bucket's own splits: short derived ranges aggregate
      // these instead of forcing a records-only split that would erase
      // stats providers. No extra requests — the payload is already here.
      const enriched = withStatsBreakdownCosts(result);
      results[index] = {
        label: bucket.label,
        from: new Date(bucket.from.getTime()),
        to: new Date(bucket.to.getTime()),
        totals: result.totals,
        ...(enriched.models === undefined ? {} : { models: enriched.models }),
        ...(enriched.providers === undefined ? {} : { providers: enriched.providers }),
      };
    } catch (error) {
      if (isCancellationError(error) || (error instanceof DomainError && error.code === "cancelled")) {
        throw error;
      }
      // A range mismatch means the server cannot honor bounded stats at all;
      // propagate so HybridUsageSource falls back to the message scan for the
      // whole refresh instead of returning silently gapped trends.
      if (isStatsRangeMismatch(error)) throw error;
      // Any other per-bucket failure (404, per-range 5xx after transport
      // retries, malformed bucket payload) is isolated: the bucket is omitted
      // and remaining buckets still resolve. Callers must treat a short
      // bucket list as partial rather than complete.
      results[index] = undefined;
    }
  }));
  throwIfAborted(options.signal);
  return results.filter((value): value is UsageTrendBucket => value !== undefined);
}

/** UsageSource implementation for a range-validated /api/session/stats path. */
export class OpenCodeStatsSource implements UsageSource {
  readonly transport: OpenCodeTransport;

  constructor(transport: OpenCodeTransport) {
    this.transport = transport;
  }

  async collect(request: CollectionRequest): Promise<CollectionResult> {
    throwIfAborted(request.signal);
    const capturedAtMs = request.capturedAt.getTime();
    const trendLimiter = createLimiter(TREND_WORKERS);
    const projectLimiter = createLimiter(PROJECT_WORKERS);
    const totalsByWindow: Partial<Record<UsageWindowKind, UsageTotals>> = {};
    const modelsByWindow: Partial<Record<UsageWindowKind, NonNullable<CollectionResult["models"]>>> = {};
    const providersByWindow: Partial<Record<UsageWindowKind, NonNullable<CollectionResult["providers"]>>> = {};
    const projectsByWindow: Partial<Record<UsageWindowKind, NonNullable<CollectionResult["projects"]>>> = {};
    const trendsByWindow: Partial<Record<UsageWindowKind, readonly UsageTrendBucket[]>> = {};
    let models = undefined;
    let providers = undefined;
    let projects = undefined;

    // Fetch health and the project list together. Project-list failures are
    // non-fatal: the stats total remains usable without per-project split.
    //
    // Project filter heuristic: drop the synthetic global entries (`canonical
    // === "/"` or `id === "global"`) which aggregate every project and would
    // double-count if kept alongside per-project stats (they also typically
    // return zero for a scoped query). All remaining projects are queried and
    // only those with recorded_total > 0 are kept (see
    // collectProjectBreakdowns); per-project failures are isolated and skipped
    // rather than aborting the refresh.
    const healthPromise = this.transport.getHealth({ signal: request.signal });
    const allProjectsPromise = (async (): Promise<ReadonlyArray<OpenCodeProject>> => {
      if (request.project !== undefined) return [];
      if (typeof (this.transport as unknown as { listProjects?: unknown }).listProjects !== "function") return [];
      try {
        const fetched = await (this.transport as unknown as { listProjects: (opts: unknown) => Promise<ReadonlyArray<OpenCodeProject>> }).listProjects({ signal: request.signal });
        return (fetched as ReadonlyArray<OpenCodeProject>).filter((p) => p.canonical !== "/" && p.id !== "global");
      } catch (error) {
        if (isCancellationError(error) || (error instanceof DomainError && error.code === "cancelled")) throw error;
        return [];
      }
    })();
    const [health, allProjects] = await Promise.all([healthPromise, allProjectsPromise]);
    throwIfAborted(request.signal);

    // Aggregate stats for every requested window run concurrently, then are
    // associated with their immutable requested windows in request order. A
    // stats total is never combined with a message-scan total by this source.
    const aggregateResults = await Promise.all(request.windows.map((window) => {
      throwIfAborted(request.signal);
      const options: StatsRequestOptions = {
        project: request.project,
        signal: request.signal,
      };
      return this.transport.getSessionStats(window, options);
    }));
    for (let index = 0; index < request.windows.length; index += 1) {
      const window = request.windows[index]!;
      const result = aggregateResults[index]!;
      const enriched = withStatsBreakdownCosts(result);
      totalsByWindow[window.kind] = result.totals;
      // Keep the widest requested window's breakdown for backwards-compatible
      // global fields, while also retaining each response for the selected
      // dashboard period.
      if (enriched.models !== undefined) {
        models = enriched.models;
        modelsByWindow[window.kind] = enriched.models;
      }
      if (enriched.providers !== undefined) {
        providers = enriched.providers;
        providersByWindow[window.kind] = enriched.providers;
      }
    }

    const cacheLookup = buildTrendCacheLookup(request.statsTrendCache, health.fingerprint, request);
    const cacheForWindow = (kind: UsageWindowKind): TrendBucketCache | undefined => {
      if (cacheLookup === undefined) return undefined;
      const buckets = cacheLookup.byKind.get(kind);
      if (buckets === undefined) return undefined;
      return { cacheCapturedAtMs: cacheLookup.cacheCapturedAtMs, buckets };
    };
    const rangeCache = cacheLookup === undefined
      ? undefined
      : { cacheCapturedAtMs: cacheLookup.cacheCapturedAtMs, buckets: cacheLookup.range };

    const now = request.capturedAt.getTime();
    const dayWindow = request.windows.find((candidate) => candidate.kind === "day");
    const rangeTimezone = request.windows[0]?.timezone ?? "UTC";
    const projectRanges = [
      { minutes: 15, parent: totalsByWindow["hour"] },
      { minutes: 30, parent: totalsByWindow["hour"] },
      { minutes: 120, parent: totalsByWindow["day"] },
      { minutes: 300, parent: totalsByWindow["day"] },
    ];

    // Window trends, window project splits, derived project ranges, and the
    // high-resolution 2h range all run concurrently through the two shared
    // limiters. Output ordering is restored from indexed/keyed results below.
    const trendWindowPromises = request.windows.map(async (window) => {
      const options: StatsRequestOptions = { project: request.project, signal: request.signal };
      const trends = await collectTrendBuckets(
        this.transport,
        window,
        options,
        trendLimiter,
        capturedAtMs,
        cacheForWindow(window.kind),
      );
      return { kind: window.kind, trends };
    });

    // High-resolution trends for the dashboard-only 2h card: 192 buckets at
    // 37.5 seconds instead of 48 sliced day buckets at 2.5 minutes. Skipped
    // when the day parent is empty so an idle day costs no extra calls;
    // per-bucket failures degrade to a gapped (partial) range like window
    // trends. The renderer matches this by exact from/to instants and falls
    // back to slicing the parent day buckets when it is absent (old caches).
    const rangeTrendPromise = (async (): Promise<RangeTrends | undefined> => {
      throwIfAborted(request.signal);
      const dayParent = totalsByWindow["day"];
      if (dayWindow === undefined || dayParent === undefined || dayParent.recorded_total === 0) return undefined;
      const from = new Date(now - 120 * 60 * 1000);
      const to = new Date(now);
      const trends = await collectTrendBuckets(
        this.transport,
        { ...dayWindow, from, to, label: "last 120 minutes" },
        { project: request.project, signal: request.signal },
        trendLimiter,
        capturedAtMs,
        rangeCache,
        TWO_HOUR_RANGE_BUCKET_MS,
      );
      return trends.length > 0 ? { from, to, trends: [...trends] } : undefined;
    })();

    // Discover active projects once in the widest requested window (normally
    // month). Every narrower window and derived range is a subset of its past
    // range, so querying the other all-time projects there would only return
    // zeros. Falls back to querying every project when no window contains all
    // requested past ranges.
    const discoveryWindow = selectProjectDiscoveryWindow(request.windows, capturedAtMs);
    const discoveryParent = discoveryWindow === undefined ? undefined : totalsByWindow[discoveryWindow.kind];
    const discoveryCandidates = discoveryWindow === undefined
      ? allProjects
      : projectsActiveSince(allProjects, discoveryWindow.from.getTime());
    let discoveryProject: ProjectBreakdownResult = { breakdowns: [], activeProjectIds: [] };
    if (
      discoveryCandidates.length > 0 &&
      discoveryWindow !== undefined &&
      discoveryParent !== undefined &&
      discoveryParent.recorded_total > 0
    ) {
      discoveryProject = await collectProjectBreakdowns(
        this.transport,
        discoveryWindow,
        discoveryCandidates,
        projectLimiter,
        request.signal,
      );
    }
    throwIfAborted(request.signal);
    const discoveryUsable =
      discoveryWindow !== undefined && discoveryParent !== undefined && discoveryParent.recorded_total > 0;
    const narrowedProjects = discoveryUsable
      ? (() => {
          const active = new Set(discoveryProject.activeProjectIds);
          return discoveryCandidates.filter((project) => active.has(project.id));
        })()
      : allProjects;

    const projectWindowPromises = request.windows.map(async (window) => {
      const parent = totalsByWindow[window.kind];
      if (allProjects.length === 0 || parent === undefined || parent.recorded_total === 0) {
        return { kind: window.kind, breakdowns: [] as ReadonlyArray<UsageBreakdown> };
      }
      if (discoveryUsable && discoveryWindow !== undefined && window.kind === discoveryWindow.kind) {
        return { kind: window.kind, breakdowns: discoveryProject.breakdowns };
      }
      const candidates = projectsActiveSince(narrowedProjects, window.from.getTime());
      if (candidates.length === 0) {
        return { kind: window.kind, breakdowns: [] as ReadonlyArray<UsageBreakdown> };
      }
      const { breakdowns } = await collectProjectBreakdowns(
        this.transport,
        window,
        candidates,
        projectLimiter,
        request.signal,
      );
      return { kind: window.kind, breakdowns };
    });

    const rangeProjectPromises = projectRanges.map(async ({ minutes, parent }) => {
      throwIfAborted(request.signal);
      if (allProjects.length === 0 || parent === undefined || parent.recorded_total === 0) {
        return undefined;
      }
      const from = new Date(now - minutes * 60 * 1000);
      const to = new Date(now);
      const candidates = projectsActiveSince(narrowedProjects, from.getTime());
      if (candidates.length === 0) return undefined;
      const { breakdowns } = await collectProjectBreakdowns(
        this.transport,
        { kind: "hour", semantics: "rolling-hour", timezone: rangeTimezone, from, to, label: `last ${minutes} minutes` },
        candidates,
        projectLimiter,
        request.signal,
      );
      return breakdowns.length > 0 ? { from, to, projects: breakdowns } : undefined;
    });

    const [trendWindowResults, projectWindowResults, rangeProjectResults, rangeTrend] = await Promise.all([
      Promise.all(trendWindowPromises),
      Promise.all(projectWindowPromises),
      Promise.all(rangeProjectPromises),
      rangeTrendPromise,
    ]);
    throwIfAborted(request.signal);

    for (const { kind, trends } of trendWindowResults) {
      trendsByWindow[kind] = trends;
    }
    for (const { kind, breakdowns } of projectWindowResults) {
      if (breakdowns.length > 0) {
        projects = breakdowns;
        projectsByWindow[kind] = breakdowns;
      }
    }
    const projectSplitsByRange = rangeProjectResults.filter(
      (value): value is RangeProjectSplits => value !== undefined,
    );
    const trendsByRange: RangeTrends[] = rangeTrend !== undefined ? [rangeTrend] : [];

    // Persist only observed buckets (never synthesized future zeros) so a
    // later collect cannot reuse a placeholder as historical data.
    const cacheTrendsByWindow: Partial<Record<UsageWindowKind, readonly UsageTrendBucket[]>> = {};
    for (const { kind, trends } of trendWindowResults) {
      cacheTrendsByWindow[kind] = trends.filter((bucket) => bucket.from.getTime() < capturedAtMs);
    }
    const cacheTrendsByRange: RangeTrends[] = [];
    if (rangeTrend !== undefined) {
      const observed = rangeTrend.trends.filter((bucket) => bucket.from.getTime() < capturedAtMs);
      if (observed.length > 0) {
        cacheTrendsByRange.push({
          from: new Date(rangeTrend.from.getTime()),
          to: new Date(rangeTrend.to.getTime()),
          trends: observed,
        });
      }
    }
    const statsTrendCache: StatsTrendCache = {
      fingerprint: health.fingerprint,
      project: request.project,
      capturedAt: new Date(request.capturedAt.getTime()),
      trendsByWindow: cacheTrendsByWindow as UsageTrendsByWindow,
      trendsByRange: cacheTrendsByRange,
    };

    throwIfAborted(request.signal);
    return {
      capturedAt: new Date(request.capturedAt.getTime()),
      windows: request.windows,
      source: "stats",
      records: [],
      totalsByWindow,
      ...(models === undefined ? {} : { models }),
      ...(providers === undefined ? {} : { providers }),
      ...(projects === undefined ? {} : { projects }),
      ...(Object.keys(modelsByWindow).length === 0 ? {} : { modelsByWindow: modelsByWindow as UsageBreakdownsByWindow }),
      ...(Object.keys(providersByWindow).length === 0 ? {} : { providersByWindow: providersByWindow as UsageBreakdownsByWindow }),
      ...(Object.keys(projectsByWindow).length === 0 ? {} : { projectsByWindow: projectsByWindow as UsageBreakdownsByWindow }),
      ...(Object.keys(trendsByWindow).length === 0 ? {} : { trendsByWindow: trendsByWindow as UsageTrendsByWindow }),
      ...(projectSplitsByRange.length === 0 ? {} : { projectSplitsByRange }),
      ...(trendsByRange.length === 0 ? {} : { trendsByRange }),
      statsTrendCache,
      coverage: completeStatsCoverage,
      serverFingerprint: health.fingerprint,
      serverVersion: health.version,
    };
  }
}

export function createOpenCodeStatsSource(transport: OpenCodeTransport): OpenCodeStatsSource {
  return new OpenCodeStatsSource(transport);
}
