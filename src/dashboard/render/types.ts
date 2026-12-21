import type {
  CollectionResult,
  StoredSnapshot,
  TokenComponents,
  UsageTotals,
  UsageWindow,
  UsageWindowKind,
} from "../../domain/index.js";
import { USAGE_WINDOW_KINDS, TWO_HOUR_RANGE_BUCKET_MS, createUsageTrendBuckets } from "../../domain/index.js";
import {
  costForTokens,
  estimatedCost,
  estimatedCostForBreakdowns,
  pricingForModel,
} from "../../pricing/pricing.js";

export type DateLike = Date | string | number;

export interface CoverageView {
  readonly complete: boolean;
  readonly sessionsDiscovered: number;
  readonly sessionsScanned: number;
  readonly sessionsSkipped: number;
  readonly pagesRead: number;
  readonly jobsRetried: number;
  readonly provisionalMessages: number;
  readonly errors: ReadonlyArray<{
    readonly code: string;
    readonly message?: string;
    readonly sessionID?: string;
    readonly retryable: boolean;
  }>;
}

export interface TrendBucket {
  readonly label: string;
  readonly totals: UsageTotals;
  readonly from?: DateLike;
  readonly to?: DateLike;
  /** Per-bucket splits when the source reported them (stats buckets). */
  readonly models?: ReadonlyArray<BreakdownTotal>;
  readonly providers?: ReadonlyArray<BreakdownTotal>;
}

export interface BreakdownTotal {
  readonly name: string;
  readonly provider?: string;
  readonly totals: UsageTotals;
  readonly cost?: number;
}

export interface DashboardWindow {
  readonly window: UsageWindow;
  readonly totals: UsageTotals;
  readonly cost?: number;
  /**
   * True when a derived sub-window had no evidence at all (no parent trend
   * buckets in range and no records). Cards must render n/a, never zero.
   */
  readonly unmeasured?: boolean;
  readonly trends: ReadonlyArray<TrendBucket>;
  readonly models: ReadonlyArray<BreakdownTotal>;
  readonly providers: ReadonlyArray<BreakdownTotal>;
  readonly projects: ReadonlyArray<BreakdownTotal>;
}

/**
 * Dashboard-only sub-windows. These are never collected, cached, or emitted
 * in JSON/table/CLI output — the renderer derives them from already-collected
 * data (parent trend buckets first, records as fallback).
 */
export const DERIVED_CARD_KINDS = ["15m", "30m", "2h", "5h"] as const;
export type DerivedCardKind = (typeof DERIVED_CARD_KINDS)[number];

/** Every card the dashboard can show: collected windows plus derived ones. */
export type DashboardCardKind = UsageWindowKind | DerivedCardKind;

/** Fixed cycle order for the settings card slots. */
export const CARD_KIND_ORDER: readonly DashboardCardKind[] = [
  "hour",
  "day",
  "week",
  "month",
  "15m",
  "30m",
  "2h",
  "5h",
];

/** Legacy layout. New installs and legacy settings files start here. */
export const DEFAULT_VISIBLE_CARDS: readonly DashboardCardKind[] = [
  "hour",
  "day",
  "week",
  "month",
];

/** Fixed 6-card layout: duration-ascending from 30m to Month. */
export const DEFAULT_WIDE_CARDS: readonly DashboardCardKind[] = [
  "30m",
  "hour",
  "2h",
  "5h",
  "day",
  "month",
];

export function isDashboardCardKind(value: unknown): value is DashboardCardKind {
  return typeof value === "string" &&
    ((USAGE_WINDOW_KINDS as readonly string[]).includes(value) ||
      (DERIVED_CARD_KINDS as readonly string[]).includes(value));
}

export function isDerivedCardKind(value: unknown): value is DerivedCardKind {
  return typeof value === "string" &&
    (DERIVED_CARD_KINDS as readonly string[]).includes(value);
}

/** How many top cards render: the legacy four or the wide six. */
export const VISIBLE_CARD_COUNTS = [4, 6] as const;
export type VisibleCardCount = (typeof VISIBLE_CARD_COUNTS)[number];

/**
 * Normalize a visible-cards list to exactly four or six kinds. The same kind
 * may appear twice (e.g. two hour cards side by side). An explicit count
 * wins; otherwise more than four valid entries selects six (extras dropped
 * past six) and anything else selects four. Legacy or corrupt values fall
 * back to the default layout; gaps are filled with unused kinds from the
 * cycle order (whose first four entries are the legacy defaults).
 */
export function normalizeVisibleCards(value: unknown, count?: VisibleCardCount): DashboardCardKind[] {
  const kept: DashboardCardKind[] = [];
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (isDashboardCardKind(entry)) {
        kept.push(entry);
      }
    }
  }
  const target: VisibleCardCount = count ?? (kept.length > 4 ? 6 : 4);
  const trimmed = kept.slice(0, target);
  for (const kind of CARD_KIND_ORDER) {
    if (trimmed.length === target) break;
    if (!trimmed.includes(kind)) trimmed.push(kind);
  }
  return trimmed;
}

export interface DashboardSnapshot {
  readonly windows: Readonly<Record<UsageWindowKind, DashboardWindow>>;
  /** Derived sub-windows, computed from collected data at normalize time. */
  readonly derived: Readonly<Record<DerivedCardKind, DashboardWindow>>;
  readonly source: string;
  readonly version: string;
  readonly lastUpdated: DateLike | null;
  readonly nextRefreshAt: DateLike | null;
  readonly stale: boolean;
  readonly coverage: CoverageView;
  readonly models: ReadonlyArray<BreakdownTotal>;
  readonly providers: ReadonlyArray<BreakdownTotal>;
  readonly projects: ReadonlyArray<BreakdownTotal>;
}

export type DashboardSnapshotInput =
  | CollectionResult
  | StoredSnapshot
  | DashboardSnapshot
  | Readonly<Record<string, unknown>>;

export interface DashboardSettingsView {
  readonly visible: boolean;
  readonly enabledProviders: ReadonlyArray<string>;
  readonly refreshIntervalSeconds: number;
  readonly focusedIndex: number;
  /** Show the Providers breakdown table. Undefined (legacy) means shown. */
  readonly showProvidersTable?: boolean;
  /** Show the Projects breakdown table. Undefined (legacy) means shown. */
  readonly showProjectsTable?: boolean;
  /** Show the live aggregate TPS banner. Undefined (legacy) means shown. */
  readonly showLiveTps?: boolean;
  /** Live TPS banner height in rows: 1, 3, or 5. Undefined (legacy) means 3. */
  readonly liveTpsSize?: LiveTpsSize;
  /** TPS visual update rate. Undefined (legacy) means "2ps". */
  readonly liveTpsRate?: LiveTpsRate;
  /** Four or six visible top cards. Undefined (legacy) means hour/day/week/month. */
  readonly visibleCards?: ReadonlyArray<DashboardCardKind>;
  /**
   * The inactive card set: the remembered six when four show, the remembered
   * four when six show. Toggling the count swaps the two, so each layout
   * survives a round trip. Undefined means defaults.
   */
  readonly inactiveCards?: ReadonlyArray<DashboardCardKind>;
}

export interface DashboardProjectsView {
  readonly visible: boolean;
}

export interface LiveTpsView {
  readonly available: boolean;
  readonly tps: number;
  readonly activeSessions: number;
  /** Rolling 10-minute average used for adaptive color. */
  readonly averageTps?: number;
  /**
   * Continuous color level from the animator: 0 = red, 1 = orange,
   * 2 = green. When absent, the renderer derives a discrete color from the
   * TPS/average thresholds as before.
   */
  readonly rateLevel?: number;
}

/** Vertical sizes offered for the live TPS banner. */
export const LIVE_TPS_SIZES = [1, 3, 5] as const;
export type LiveTpsSize = (typeof LIVE_TPS_SIZES)[number];

export function isLiveTpsSize(value: unknown): value is LiveTpsSize {
  return value === 1 || value === 3 || value === 5;
}

export function normalizeLiveTpsSize(value: unknown): LiveTpsSize {
  return isLiveTpsSize(value) ? value : 3;
}

/** Cycle 1 -> 3 -> 5 -> 1. */
export function nextLiveTpsSize(value: LiveTpsSize): LiveTpsSize {
  const index = LIVE_TPS_SIZES.indexOf(value);
  return LIVE_TPS_SIZES[(index + 1) % LIVE_TPS_SIZES.length]!;
}

/** Live TPS visual update rates. */
export const LIVE_TPS_RATES = ["2ps", "3ps", "4ps", "smooth"] as const;
export type LiveTpsRate = (typeof LIVE_TPS_RATES)[number];

export function isLiveTpsRate(value: unknown): value is LiveTpsRate {
  return value === "2ps" || value === "3ps" || value === "4ps" || value === "smooth";
}

export function normalizeLiveTpsRate(value: unknown): LiveTpsRate {
  return isLiveTpsRate(value) ? value : "2ps";
}

/** Cycle 2ps -> 3ps -> 4ps -> smooth -> 2ps. */
export function nextLiveTpsRate(value: LiveTpsRate): LiveTpsRate {
  const index = LIVE_TPS_RATES.indexOf(value);
  return LIVE_TPS_RATES[(index + 1) % LIVE_TPS_RATES.length]!;
}

export interface DashboardRenderOptions {
  readonly ansi?: boolean;
  readonly isTTY?: boolean;
  readonly color?: boolean;
  readonly width?: number;
  readonly now?: DateLike;
  /** Active card. May be a derived sub-window; collection always covers all four base windows. */
  readonly selectedWindow?: DashboardCardKind;
  /** Which four cards to show. Defaults to the legacy hour/day/week/month layout. */
  readonly visibleCards?: ReadonlyArray<DashboardCardKind>;
  /** Terminal rows for bottom-pinning the footer. Undefined keeps content packed (pipes, tests). */
  readonly height?: number;
  readonly help?: boolean;
  readonly previousLineCount?: number;
  readonly settings?: DashboardSettingsView;
  readonly projects?: DashboardProjectsView;
  /**
   * Per-table collapse state. A table collapses when it has more than
   * COLLAPSE_THRESHOLD rows and its flag is true. View-only state, not persisted.
   */
  readonly collapsedTables?: {
    readonly models?: boolean;
    readonly providers?: boolean;
    readonly projects?: boolean;
  };
  /** Which breakdown table has keyboard focus (when settings panel is closed). */
  readonly focusedTable?: "models" | "providers" | "projects";
  /** Live aggregate TPS from all open OpenCode2 sessions. Dashboard-only. */
  readonly liveTps?: LiveTpsView;
  /**
   * App version shown in the bottom credit bar (e.g. "0.1.13", rendered as
   * "v0.1.13"). Optional — the renderer falls back to the shared package.json
   * resolver when absent so tests and `--once` paths keep working.
   */
  readonly appVersion?: string;
}

export interface OutputOptions extends DashboardRenderOptions {
  readonly format?: "auto" | "dashboard" | "table" | "json";
  readonly prettyJson?: boolean;
}

type UnknownRecord = Record<string, unknown>;

const WINDOW_KINDS = USAGE_WINDOW_KINDS;
const COMPONENTS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const;

/**
 * Lenient-normalization debug counters. normalizeDashboardSnapshot never
 * throws on corrupt input — it substitutes defaults — but when
 * OC2TOKEN_DEBUG is set callers (cli) may inspect these to notice data loss.
 */
export interface NormalizeDebugCounters {
  droppedBreakdowns: number;
  invalidDates: number;
  invalidCounts: number;
}

export const normalizeDebugCounters: NormalizeDebugCounters & { reset(): void } = {
  droppedBreakdowns: 0,
  invalidDates: 0,
  invalidCounts: 0,
  reset() {
    this.droppedBreakdowns = 0;
    this.invalidDates = 0;
    this.invalidCounts = 0;
  },
};

export function resetNormalizeDebugCounters(): void {
  normalizeDebugCounters.reset();
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}

function asRecord(value: unknown): UnknownRecord {
  return isRecord(value) ? value : {};
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asDate(value: unknown): DateLike | null {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      normalizeDebugCounters.invalidDates += 1;
      return null;
    }
    return new Date(value.getTime());
  }
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      normalizeDebugCounters.invalidDates += 1;
      return null;
    }
    return parsed.toISOString();
  }
  return null;
}

function asCount(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  // Lenient: corrupt counts become 0 but are counted for debug visibility.
  if (typeof value === "number" || typeof value === "string") {
    normalizeDebugCounters.invalidCounts += 1;
  }
  return 0;
}

function tokenInput(value: unknown): UnknownRecord {
  const record = asRecord(value);
  const cache = asRecord(record.cache);
  return {
    input: record.input,
    output: record.output,
    reasoning: record.reasoning,
    cacheRead: record.cacheRead ?? cache.read,
    cacheWrite: record.cacheWrite ?? cache.write,
  };
}

function totalsFor(value: unknown): UsageTotals {
  const input = tokenInput(value);
  const components: TokenComponents = {
    input: asCount(input.input),
    output: asCount(input.output),
    reasoning: asCount(input.reasoning),
    cacheRead: asCount(input.cacheRead),
    cacheWrite: asCount(input.cacheWrite),
  };
  const recorded_total = COMPONENTS.reduce((sum, name) => sum + components[name], 0);
  return { ...components, recorded_total };
}

function dateForWindow(value: unknown, fallback: Date): Date {
  const date = asDate(value);
  return date === null ? new Date(fallback.getTime()) : new Date(date);
}

function fallbackWindow(kind: UsageWindowKind, timezone: string): UsageWindow {
  const now = new Date(0);
  const from = new Date(kind === "hour" ? -60 * 60 * 1000 : kind === "month" ? -30 * 24 * 60 * 60 * 1000 : 0);
  const to = kind === "hour" || kind === "month" ? now : new Date(60 * 60 * 1000);
  return {
    kind,
    semantics: kind === "hour" ? "rolling-hour" : kind === "day" ? "local-day" : kind === "week" ? "iso-week" : "rolling-month",
    timezone,
    from,
    to,
    label: kind === "hour" ? "last 60 minutes" : kind === "day" ? "today" : kind === "week" ? "this week" : "last 30 days",
    ...(kind === "day" ? { localDate: "1970-01-01" } : {}),
    ...(kind === "week" ? { isoWeekYear: 1970, isoWeek: 1, isoWeekLabel: "1970-W01" } : {}),
  } as UsageWindow;
}

function normalizeWindow(kind: UsageWindowKind, value: unknown, timezone: string): UsageWindow {
  const source = asRecord(value);
  const fallback = fallbackWindow(kind, timezone);
  const from = dateForWindow(source.from, fallback.from);
  const to = dateForWindow(source.to, fallback.to);
  const common = {
    kind,
    semantics: asString(source.semantics, fallback.semantics),
    timezone: asString(source.timezone, timezone),
    from,
    to,
    label: asString(source.label, fallback.label),
  };
  if (kind === "day") {
    return {
      ...common,
      kind,
      semantics: "local-day",
      localDate: asString(source.localDate, asString(source.label, "today")),
    } as UsageWindow;
  }
  if (kind === "week") {
    return {
      ...common,
      kind,
      semantics: "iso-week",
      isoWeekYear: asCount(source.isoWeekYear) || 1970,
      isoWeek: asCount(source.isoWeek) || 1,
      isoWeekLabel: asString(source.isoWeekLabel, asString(source.label, "1970-W01")),
    } as UsageWindow;
  }
  return { ...common, kind, semantics: kind === "month" ? "rolling-month" : "rolling-hour" } as UsageWindow;
}

function normalizeTrend(value: unknown): TrendBucket | null {
  const source = asRecord(value);
  const label = asString(source.label ?? source.name ?? source.bucket, "");
  if (!label) return null;
  // Retain per-bucket splits (stats buckets carry them; record-built buckets
  // do not). Dropped here, short derived ranges lose stats providers on every
  // cache read — the splits must survive normalization, not just collection.
  const models = Array.isArray(source.models) ? normalizeBreakdown(source.models) : undefined;
  const providers = Array.isArray(source.providers) ? normalizeBreakdown(source.providers) : undefined;
  return {
    label,
    totals: totalsFor(source.totals ?? source.usage ?? source),
    ...(source.from === undefined ? {} : { from: asDate(source.from) ?? undefined }),
    ...(source.to === undefined ? {} : { to: asDate(source.to) ?? undefined }),
    ...(models === undefined || models.length === 0 ? {} : { models }),
    ...(providers === undefined || providers.length === 0 ? {} : { providers }),
  };
}

function normalizeTrends(value: unknown): ReadonlyArray<TrendBucket> {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeTrend).filter((item): item is TrendBucket => item !== null);
}

function normalizeBreakdown(value: unknown): ReadonlyArray<BreakdownTotal> {
  if (!Array.isArray(value)) return [];
  const result: BreakdownTotal[] = [];
  for (const item of value) {
    const source = asRecord(item);
    const name = asString(source.name ?? source.model ?? source.provider ?? source.key, "");
    if (!name) {
      normalizeDebugCounters.droppedBreakdowns += 1;
      continue;
    }
    const provider = asOptionalString(source.provider);
    const totals = totalsFor(source.totals ?? source.usage ?? source);
    const hasExplicitCost = "cost" in source;
    let cost: number | undefined;
    if (hasExplicitCost) {
      const raw = source.cost;
      cost = typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
    } else {
      cost = estimatedCost(totals, name);
    }
    result.push({
      name,
      ...(provider === undefined ? {} : { provider }),
      totals,
      ...(cost === undefined ? {} : { cost }),
    });
  }
  return result.sort((left, right) =>
    right.totals.recorded_total - left.totals.recorded_total ||
    left.name.localeCompare(right.name) ||
    (left.provider ?? "").localeCompare(right.provider ?? ""),
  );
}

function normalizeCoverage(value: unknown, stale: boolean): CoverageView {
  const source = asRecord(value);
  const errors = Array.isArray(source.errors)
    ? source.errors.map((item) => {
        const error = asRecord(item);
        return {
          code: asString(error.code, "unknown"),
          ...(asOptionalString(error.message) === undefined
            ? {}
            : { message: asOptionalString(error.message) }),
          ...(asOptionalString(error.sessionID) === undefined
            ? {}
            : { sessionID: asOptionalString(error.sessionID) }),
          retryable: error.retryable === true,
        };
      })
    : [];
  return {
    complete: stale ? false : source.complete === true,
    sessionsDiscovered: asCount(source.sessionsDiscovered),
    sessionsScanned: asCount(source.sessionsScanned),
    sessionsSkipped: asCount(source.sessionsSkipped),
    pagesRead: asCount(source.pagesRead),
    jobsRetried: asCount(source.jobsRetried),
    provisionalMessages: asCount(source.provisionalMessages),
    errors,
  };
}

function readWindowData(root: UnknownRecord, kind: UsageWindowKind): UnknownRecord {
  const windows = Array.isArray(root.windows)
    ? root.windows.find((value) => asRecord(value).kind === kind)
    : asRecord(root.windows)[kind];
  const candidate = asRecord(windows);
  const collection = asRecord(root.windowData);
  const collectionCandidate = asRecord(collection[kind]);
  return Object.keys(candidate).length > 0 ? candidate : collectionCandidate;
}

function readTotals(root: UnknownRecord, kind: UsageWindowKind, data: UnknownRecord): UsageTotals {
  const totals = asRecord(root.totals);
  const usage = asRecord(root.usage);
  const windowTotals = asRecord(root.windowTotals ?? root.totalsByWindow);
  return totalsFor(
    data.totals ??
    totals[kind] ??
    usage[kind] ??
    windowTotals[kind] ??
    data,
  );
}

function sourceAndVersion(root: UnknownRecord): { source: string; version: string } {
  const sourceValue = root.source;
  const sourceObject = asRecord(sourceValue);
  const source = typeof sourceValue === "string"
    ? sourceValue
    : asString(sourceObject.kind ?? sourceObject.name ?? sourceObject.type, "unknown");
  return {
    source,
    version: asString(root.version ?? root.serverVersion ?? sourceObject.version, "unknown"),
  };
}

function bucketLabel(date: Date, timezone: string, kind: UsageWindowKind): string {
  try {
    return new Intl.DateTimeFormat("en-CA", kind === "week" || kind === "month"
      ? { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }
      : { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
    ).format(date);
  } catch {
    return date.toISOString();
  }
}

function deriveTrends(
  root: UnknownRecord,
  kind: UsageWindowKind,
  window: UsageWindow,
): ReadonlyArray<TrendBucket> {
  if (!Array.isArray(root.records)) return [];
  const duration = window.to.getTime() - window.from.getTime();
  // Mirrors createUsageTrendBuckets: 15s hour and 3h month buckets keep
  // record-built trends interchangeable with collected ones. Record-built
  // day grids use the same 37.5s grain as the collected 2h range (192 bars per
  // 2 hours) so the 2h card slices 192 bars from either source; the day graph
  // resamples to the same picture. Record grids cost no API calls, only
  // in-memory buckets. The day cap covers a 25-hour DST day (2400 buckets);
  // the week cap covers a 169-hour DST week (113 buckets). The week grid is
  // reused from createUsageTrendBuckets (midnight-anchored) so record
  // assignment matches collected stats buckets exactly, including the
  // irregular final bucket on DST transition days.
  const weekGrid = kind === "week" ? createUsageTrendBuckets(window) : undefined;
  const bucketDuration = kind === "hour"
    ? 15 * 1000
    : kind === "day"
      ? TWO_HOUR_RANGE_BUCKET_MS
      : kind === "week" || kind === "month"
        ? 3 * 60 * 60 * 1000
        : 24 * 60 * 60 * 1000;
  const maxBucketCount = kind === "hour" ? 240 : kind === "day" ? 2400 : kind === "week" ? 120 : kind === "month" ? 240 : 7;
  const bucketCount = Math.max(1, Math.min(maxBucketCount, Math.ceil(duration / bucketDuration)));
  const values = weekGrid !== undefined
    ? weekGrid.map((bucket) => ({
      label: bucket.label,
      from: new Date(bucket.from.getTime()),
      to: new Date(bucket.to.getTime()),
      totals: { ...zeroTotals() },
    }))
    : Array.from({ length: bucketCount }, (_, index) => {
      const from = new Date(window.from.getTime() + index * bucketDuration);
      const to = new Date(Math.min(window.to.getTime(), from.getTime() + bucketDuration));
      return {
        label: bucketLabel(from, window.timezone, kind),
        from,
        to,
        totals: {
          input: 0,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          recorded_total: 0,
        },
      };
    });

  for (const item of root.records) {
    const record = asRecord(item);
    if (record.completeness === "provisional") continue;
    const createdAt = asDate(record.createdAt ?? record.time);
    if (createdAt === null || !(createdAt instanceof Date)) continue;
    const timestamp = createdAt.getTime();
    if (timestamp < window.from.getTime() || timestamp >= window.to.getTime()) continue;
    const index = weekGrid !== undefined
      ? values.findIndex((bucket) => timestamp >= bucket.from.getTime() && timestamp < bucket.to.getTime())
      : Math.min(
        values.length - 1,
        Math.max(0, Math.floor((timestamp - window.from.getTime()) / bucketDuration)),
      );
    if (index === -1) continue;
    const next = totalsFor(record);
    const current = values[index].totals;
    for (const component of COMPONENTS) current[component] += next[component];
    current.recorded_total += next.recorded_total;
  }
  return values;
}

function recordsAsBreakdown(
  root: UnknownRecord,
  key: "model" | "provider" | "project",
  window?: UsageWindow,
): ReadonlyArray<BreakdownTotal> {
  if (!Array.isArray(root.records)) return [];
  const groups = new Map<string, { totals: UsageTotals; costSum: number; hasUnknown: boolean }>();
  for (const item of root.records) {
    const record = asRecord(item);
    if (record.completeness === "provisional") continue;
    if (window !== undefined) {
      const createdAt = asDate(record.createdAt ?? record.time);
      if (createdAt === null) continue;
      const timestamp = new Date(createdAt).getTime();
      if (!Number.isFinite(timestamp) || timestamp < window.from.getTime() || timestamp >= window.to.getTime()) continue;
    }
    const model = asOptionalString(record.model);
    const rawName = asOptionalString(record[key]);
    let name: string | undefined;
    if (key === "provider") {
      // Unify on raw provider names ("opencode", "codex", "antigravity",
      // "pi", "deepseek", "freebuff", "vibe") to match Unified totalsByProvider keys. The vendor (openai, anthropic…)
      // lives in the model prefix ("openai/gpt-5") and is shown in the Models
      // breakdown — do NOT split "opencode" into its vendor here, otherwise
      // records-derived Providers ("openai") diverge from raw ("opencode").
      // Only fall back to the model prefix when the record carries no provider.
      name = rawName ?? (model?.includes("/") ? model.split("/", 1)[0] : undefined);
    } else if (key === "project") {
      name = rawName;
      // Also accept directory-like values directly
      if (!name && typeof record.project === "string") name = record.project;
    } else {
      name = rawName;
    }
    if (!name) continue;
    const next = totalsFor(record);
    const existing = groups.get(name);
    const totals: UsageTotals = existing?.totals
      ? { ...existing.totals }
      : {
          input: 0,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          recorded_total: 0,
        };
    const mutable = totals as unknown as Record<string, number>;
    for (const component of COMPONENTS) {
      mutable[component] += next[component];
    }
    mutable.recorded_total += next.recorded_total;
    let costSum = existing?.costSum ?? 0;
    let hasUnknown = existing?.hasUnknown ?? false;
    const pricingKey = model ?? name;
    const pricing = pricingForModel(pricingKey);
    if (pricing === undefined) {
      hasUnknown = true;
    } else {
      costSum += costForTokens(next, pricing);
    }
    groups.set(name, { totals, costSum, hasUnknown });
  }
  const result: BreakdownTotal[] = [];
  for (const [name, group] of groups) {
    const cost = group.hasUnknown ? undefined : Math.round(group.costSum * 1_000_000) / 1_000_000;
    result.push({
      name,
      totals: group.totals,
      ...(cost === undefined ? {} : { cost }),
    });
  }
  return result.sort((left, right) =>
    right.totals.recorded_total - left.totals.recorded_total ||
    left.name.localeCompare(right.name) ||
    (left.provider ?? "").localeCompare(right.provider ?? ""),
  );
}

function breakdownFromMap(value: unknown): ReadonlyArray<BreakdownTotal> | null {
  if (!isRecord(value) || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return null;
  const sample = entries.find(([, entry]) => isRecord(entry) || typeof entry === "object");
  if (sample === undefined) return null;
  // Detect totals-like map: value looks like { opencode: { input:.. } } and not a breakdown item
  const isTotalsMap = entries.every(([, entry]) => {
    const record = asRecord(entry);
    return (
      "input" in record ||
      "output" in record ||
      "recorded_total" in record ||
      "totals" in record ||
      "usage" in record
    );
  });
  if (!isTotalsMap) return null;
  const breakdown = entries.map(([name, entry]) => {
    const record = asRecord(entry);
    const totalsSource = "totals" in record || "usage" in record ? (record.totals ?? record.usage) : entry;
    return { name, provider: keyIsProvider(name) ? name : undefined, totals: totalsFor(totalsSource) } as unknown as BreakdownTotal & { totals: unknown };
  });
  // Require at least provider-like keys for provider maps
  return breakdown.length > 0 ? normalizeBreakdown(breakdown as unknown as ReadonlyArray<BreakdownTotal>) : null;
}

function keyIsProvider(value: string): boolean {
  return (
    value === "opencode" ||
    value === "codex" ||
    value === "antigravity" ||
    value === "pi" ||
    value === "deepseek" ||
    value === "freebuff" ||
    value === "vibe"
  );
}

function breakdownForWindow(
  root: UnknownRecord,
  key: "model" | "provider" | "project",
  kind: UsageWindowKind,
  window: UsageWindow,
): ReadonlyArray<BreakdownTotal> {
  const byWindowKey = key === "model" ? "modelsByWindow" : key === "provider" ? "providersByWindow" : "projectsByWindow";
  const byWindow = asRecord(root[byWindowKey]);
  const scoped = byWindow[kind];
  if (Array.isArray(scoped)) return normalizeBreakdown(scoped);
  const scopedMap = breakdownFromMap(scoped);
  if (scopedMap !== null) return scopedMap;

  // Additive alias: totalsByProvider / totalsByWindow style maps
  if (key === "provider") {
    const totalsAlias = asRecord(root.totalsByProvider ?? (root as Record<string, unknown>).totalsByWindow ?? {});
    const aliasScoped = totalsAlias[kind];
    if (Array.isArray(aliasScoped)) return normalizeBreakdown(aliasScoped);
    const aliasMap = breakdownFromMap(aliasScoped);
    if (aliasMap !== null) return aliasMap;
    const aliasGlobal = asRecord(root.totalsByProvider ?? {});
    const hasProviderKeys = ["opencode", "codex", "antigravity", "pi", "deepseek", "freebuff", "vibe"].some(
      (provider) => provider in aliasGlobal,
    );
    if (hasProviderKeys) {
      const globalMap = breakdownFromMap(aliasGlobal);
      if (globalMap !== null) return globalMap;
    }
  }

  if (key === "project") {
    const totalsAlias = asRecord(root.totalsByProject ?? (root as Record<string, unknown>).totalsByProject ?? {});
    const aliasScoped = totalsAlias[kind];
    if (Array.isArray(aliasScoped)) return normalizeBreakdown(aliasScoped);
    const aliasMap = breakdownFromMap(aliasScoped);
    if (aliasMap !== null) return aliasMap;
  }

  // Message scans carry individual records rather than stats aggregates, so
  // derive the selected window directly from record creation timestamps.
  // This must come BEFORE the global fallback: otherwise an empty hour/day
  // inherits the week's global breakdown (week totals leak into hour/day).
  // When records exist, per-window truth is the window-filtered derivation
  // (possibly empty, which is correct). Stats sources have no records, so
  // they fall through to the global aggregates below.
  if (Array.isArray(root.records) && root.records.length > 0) {
    return recordsAsBreakdown(root, key, window);
  }

  const global = key === "model"
    ? root.models ?? root.modelTotals ?? asRecord(root.breakdown).models
    : key === "provider"
      ? root.providers ?? root.providerTotals ?? asRecord(root.breakdown).providers
      : root.projects ?? root.projectTotals ?? asRecord(root.breakdown).projects;
  if (Array.isArray(global)) return normalizeBreakdown(global);
  const globalMap = breakdownFromMap(global);
  if (globalMap !== null) return globalMap;

  return normalizeBreakdown(global);
}

function zeroTotals(): UsageTotals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, recorded_total: 0 };
}

function sumTotals(values: ReadonlyArray<UsageTotals>): UsageTotals {
  const totals = zeroTotals() as unknown as Record<string, number>;
  for (const value of values) {
    for (const component of COMPONENTS) totals[component]! += value[component];
    totals["recorded_total"]! += value.recorded_total;
  }
  return totals as unknown as UsageTotals;
}

/**
 * Union two split lists by entry name, summing totals and costs. Bucket
 * splits (stats sources) and record splits (file sources) describe disjoint
 * providers — merging both cannot double-count — while same-name entries
 * from overlapping evidence sum honestly. Missing costs are treated as zero
 * only when the other side has one, matching the application merge.
 */
function unionBreakdowns(
  lists: ReadonlyArray<ReadonlyArray<BreakdownTotal>>,
): BreakdownTotal[] {
  const merged = new Map<string, { totals: UsageTotals; cost: number | undefined; provider: string | undefined }>();
  for (const list of lists) {
    for (const entry of list) {
      const current = merged.get(entry.name);
      if (current === undefined) {
        merged.set(entry.name, { totals: entry.totals, cost: entry.cost, provider: entry.provider });
        continue;
      }
      current.totals = sumTotals([current.totals, entry.totals]);
      current.cost = current.cost === undefined && entry.cost === undefined
        ? undefined
        : Math.round(((current.cost ?? 0) + (entry.cost ?? 0)) * 1_000_000) / 1_000_000;
      if (current.provider === undefined) current.provider = entry.provider;
    }
  }
  return [...merged.entries()]
    .map(([name, group]) => ({
      name,
      ...(group.provider === undefined ? {} : { provider: group.provider }),
      totals: group.totals,
      ...(group.cost === undefined ? {} : { cost: group.cost }),
    }))
    .sort((left, right) =>
      right.totals.recorded_total - left.totals.recorded_total || left.name.localeCompare(right.name),
    );
}

interface DerivedSpec {
  readonly kind: DerivedCardKind;
  /** Range length in minutes, anchored at the parent window's end. */
  readonly minutes: number;
  /** Smallest collected window fully containing the range. */
  readonly parent: UsageWindowKind;
  readonly label: string;
}

const DERIVED_SPECS: readonly DerivedSpec[] = [
  { kind: "15m", minutes: 15, parent: "hour", label: "last 15 minutes" },
  { kind: "30m", minutes: 30, parent: "hour", label: "last 30 minutes" },
  { kind: "2h", minutes: 120, parent: "day", label: "last 2 hours" },
  { kind: "5h", minutes: 300, parent: "day", label: "last 5 hours" },
];

function bucketStart(bucket: TrendBucket): number | null {
  if (bucket.from === undefined) return null;
  const time = new Date(bucket.from).getTime();
  return Number.isFinite(time) ? time : null;
}

/**
 * Find stats-fetched project splits for an exact sub-range. Instants must
 * match to the millisecond: a near-miss is a different range, not evidence.
 */
function rangeProjectSplits(
  root: UnknownRecord,
  from: Date,
  to: Date,
): ReadonlyArray<BreakdownTotal> {
  const splits = root.projectSplitsByRange;
  if (!Array.isArray(splits)) return [];
  const result: BreakdownTotal[] = [];
  for (const entry of splits) {
    const record = asRecord(entry);
    const entryFrom = asDate(record.from);
    const entryTo = asDate(record.to);
    if (entryFrom === null || entryTo === null) continue;
    if (new Date(entryFrom).getTime() !== from.getTime()) continue;
    if (new Date(entryTo).getTime() !== to.getTime()) continue;
    result.push(...normalizeBreakdown(record.projects));
  }
  return result;
}

/**
 * Find collected high-resolution trends for an exact sub-range. Instants
 * must match to the millisecond: a near-miss is a different range, not
 * evidence. Mirrors rangeProjectSplits for the trendsByRange payload.
 */
function rangeTrendsFor(
  root: UnknownRecord,
  from: Date,
  to: Date,
): ReadonlyArray<TrendBucket> | undefined {
  const ranges = root.trendsByRange;
  if (!Array.isArray(ranges)) return undefined;
  for (const entry of ranges) {
    const record = asRecord(entry);
    const entryFrom = asDate(record.from);
    const entryTo = asDate(record.to);
    if (entryFrom === null || entryTo === null) continue;
    if (new Date(entryFrom).getTime() !== from.getTime()) continue;
    if (new Date(entryTo).getTime() !== to.getTime()) continue;
    const trends = normalizeTrends(record.trends);
    if (trends.length === 0) continue;
    return trends;
  }
  return undefined;
}

/**
 * Derive a dashboard-only sub-window from already-collected data. Totals and
 * trends prefer collected high-resolution range trends when their instants
 * match exactly, then the parent window's trend buckets (consistent across
 * stats and record sources, since mergeTrends/deriveTrends aggregate all
 * sources); records are the fallback when the parent has no buckets. Splits
 * union bucket/range evidence with record evidence; projects match
 * range-fetched stats splits by exact instants. Returns unmeasured when
 * neither source has evidence in range.
 *
 * `now` is the capture instant (the rolling hour's end), NOT the parent
 * window's end: calendar windows (day/week) end at a future midnight.
 */
function deriveSubWindow(
  root: UnknownRecord,
  windows: Readonly<Record<UsageWindowKind, DashboardWindow>>,
  spec: DerivedSpec,
  now: Date,
): DashboardWindow {
  const parent = windows[spec.parent];
  const to = new Date(now.getTime());
  const from = new Date(to.getTime() - spec.minutes * 60 * 1000);
  const synthWindow = { ...parent.window, from, to, label: spec.label };

  const inRange = parent.trends.filter((bucket) => {
    const start = bucketStart(bucket);
    return start !== null && start >= from.getTime() && start < to.getTime();
  });
  const inRangeHasData = inRange.some((bucket) => bucket.totals.recorded_total > 0);
  const parentHasData = parent.trends.some((bucket) => bucket.totals.recorded_total > 0);
  // Collected high-resolution range trends (the 2h card's 37.5s buckets) take
  // precedence over sliced parent buckets when their instants match exactly.
  const ranged = rangeTrendsFor(root, from, to);
  const rangedHasData = ranged?.some((bucket) => bucket.totals.recorded_total > 0) ?? false;

  let recordCount = 0;
  if (Array.isArray(root.records)) {
    for (const item of root.records) {
      const record = asRecord(item);
      if (record.completeness === "provisional") continue;
      const createdAt = asDate(record.createdAt ?? record.time);
      if (createdAt === null || !(createdAt instanceof Date)) continue;
      const timestamp = createdAt.getTime();
      if (timestamp >= from.getTime() && timestamp < to.getTime()) recordCount += 1;
    }
  }

  // In-range zeros are observed zeros (measured) when the parent shows
  // activity anywhere; otherwise with no records the range is unmeasured.
  const measured = inRangeHasData || rangedHasData || recordCount > 0 || (parentHasData && (inRange.length > 0 || ranged !== undefined));
  if (!measured) {
    return {
      window: synthWindow,
      totals: zeroTotals(),
      unmeasured: true as const,
      trends: [],
      models: [],
      providers: [],
      projects: [],
    };
  }

  // Range trends aggregate all sources consistently when present; parent
  // buckets do the same otherwise; record-built buckets cover the
  // parent-bucket gap. Either way totals sum the trends shown.
  const trends = ranged ?? (inRange.length > 0 ? inRange : deriveTrends(root, spec.parent, synthWindow));
  const totals = sumTotals(trends.map((bucket) => bucket.totals));
  // Splits union bucket evidence (stats providers) with record evidence
  // (file providers). Bucket splits alone would erase record providers in a
  // mixed range; records alone would erase stats providers. Projects union
  // range-fetched stats splits (matched by exact instants) with records;
  // without either, the split is honestly empty rather than fabricated.
  const bucketModels = trends.flatMap((bucket) => bucket.models ?? []);
  const bucketProviders = trends.flatMap((bucket) => bucket.providers ?? []);
  const rangeProjects = rangeProjectSplits(root, from, to);
  const models = unionBreakdowns([bucketModels, recordsAsBreakdown(root, "model", synthWindow)]);
  const providers = unionBreakdowns([bucketProviders, recordsAsBreakdown(root, "provider", synthWindow)]);
  const projects = unionBreakdowns([rangeProjects, recordsAsBreakdown(root, "project", synthWindow)]);
  const cost = estimatedCostForBreakdowns(models, true);
  return {
    window: synthWindow,
    totals,
    ...(cost === undefined ? {} : { cost }),
    trends,
    models,
    providers,
    projects,
  };
}

/**
 * Normalize the collector's shared-domain snapshot into the renderer's read-only
 * view. The renderer intentionally reads only metadata and token aggregates.
 */
export function normalizeDashboardSnapshot(input: DashboardSnapshotInput): DashboardSnapshot {
  const root = asRecord(input);
  const metadata = asRecord(root.metadata);
  const requestedWindows = Array.isArray(root.requestedWindows) ? root.requestedWindows : root.windows;
  const timezone = asString(
    root.timezone ??
      metadata.timezone ??
      (Array.isArray(requestedWindows) ? asRecord(requestedWindows[0]).timezone : undefined),
    "UTC",
  );
  const stale = root.stale === true;
  const sourceVersion = sourceAndVersion(root);
  const rootTrends = asRecord(root.trends);
  const trendsByWindow = asRecord(root.trendsByWindow);
  const windows = {} as Record<UsageWindowKind, DashboardWindow>;

  for (const kind of WINDOW_KINDS) {
    const windowData = readWindowData(root, kind);
    const requestedWindow = Array.isArray(requestedWindows)
      ? requestedWindows.find((value) => asRecord(value).kind === kind)
      : undefined;
    const window = normalizeWindow(
      kind,
      requestedWindow ?? windowData.window ?? windowData,
      timezone,
    );
    const suppliedTrends =
      windowData.trends ??
      (Array.isArray(rootTrends[kind]) ? rootTrends[kind] : undefined) ??
      (Array.isArray(trendsByWindow[kind]) ? trendsByWindow[kind] : undefined);
    const trends = normalizeTrends(suppliedTrends);
    const models = breakdownForWindow(root, "model", kind, window);
    const providers = breakdownForWindow(root, "provider", kind, window);
    const projects = breakdownForWindow(root, "project", kind, window);
    const totals = readTotals(root, kind, windowData);
    const rawWindowCost = estimatedCostForBreakdowns(models, true);
    const windowCost = rawWindowCost;
    windows[kind] = {
      window,
      totals,
      ...(windowCost === undefined ? {} : { cost: windowCost }),
      trends: Array.isArray(suppliedTrends) ? trends : deriveTrends(root, kind, window),
      models,
      providers,
      projects,
    };
  }

  const coverage = normalizeCoverage(root.coverage, stale);
  // Anchor derived ranges at the capture instant: the rolling hour always ends
  // there, while calendar windows end at a future midnight.
  const now = windows.hour.window.to;
  const derived = {} as Record<DerivedCardKind, DashboardWindow>;
  for (const spec of DERIVED_SPECS) {
    derived[spec.kind] = deriveSubWindow(root, windows, spec, now);
  }  const rawModelValues =
    root.models ??
    root.modelTotals ??
    asRecord(root.breakdown).models ??
    windows.week.models;
  const rawProviderValues =
    root.providers ??
    root.providerTotals ??
    asRecord(root.breakdown).providers ??
    windows.week.providers;
  const rawProjectValues =
    root.projects ??
    root.projectTotals ??
    asRecord(root.breakdown).projects ??
    windows.week.projects;
  const modelMapFallback = breakdownFromMap(rawModelValues);
  const providerMapFallback =
    breakdownFromMap(rawProviderValues) ??
    breakdownFromMap(asRecord((root as Record<string, unknown>).totalsByProvider ?? {}));
  const projectMapFallback =
    breakdownFromMap(rawProjectValues) ??
    breakdownFromMap(asRecord((root as Record<string, unknown>).totalsByProject ?? {}));
  const models = Array.isArray(rawModelValues)
    ? normalizeBreakdown(rawModelValues)
    : modelMapFallback ?? normalizeBreakdown(rawModelValues);
  const providers = Array.isArray(rawProviderValues)
    ? normalizeBreakdown(rawProviderValues)
    : providerMapFallback ?? normalizeBreakdown(rawProviderValues);
  const projects = Array.isArray(rawProjectValues)
    ? normalizeBreakdown(rawProjectValues)
    : projectMapFallback ?? normalizeBreakdown(rawProjectValues);
  // Derive from records if global is empty but window projects exist
  const derivedProjects = projects.length === 0 && Array.isArray(root.records) && root.records.length > 0
    ? recordsAsBreakdown(root, "project")
    : projects;
  const effectiveProjects = derivedProjects.length > 0 ? derivedProjects : projects;
  const hasMultiProviders =
    providers.length > 1 || Object.values(windows).some((entry) => entry.providers.length > 1);
  const source =
    sourceVersion.source === "unified" || hasMultiProviders ? "unified" : sourceVersion.source || (hasMultiProviders ? "unified" : "unknown");
  const finalSource = hasMultiProviders ? "unified" : source;
  return {
    windows,
    derived,
    source: finalSource,
    version: sourceVersion.version,
    lastUpdated: asDate(root.lastUpdated ?? metadata.lastUpdated ?? root.capturedAt),
    nextRefreshAt: asDate(root.nextRefreshAt ?? metadata.nextRefreshAt),
    stale,
    coverage,
    models,
    providers,
    projects: effectiveProjects,
  };
}

export function usageTotalsFrom(value: unknown): UsageTotals {
  return totalsFor(value);
}

export function allWindowKinds(): readonly UsageWindowKind[] {
  return WINDOW_KINDS;
}
