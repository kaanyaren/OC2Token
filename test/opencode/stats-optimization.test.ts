import assert from "node:assert/strict";
import test from "node:test";
import {
  DomainError,
  createUsageTrendBuckets,
  createUsageWindow,
  createUsageWindows,
  toUsageTotals,
  type CollectionRequest,
  type OpenCodeSessionStats,
  type OpenCodeTransport,
  type StatsTrendCache,
  type UsageTrendBucket,
  type UsageWindow,
} from "../../src/domain/index.js";
import { OpenCodeStatsSource, type StatsRequestOptions } from "../../src/opencode/index.js";
import { costForTokens, pricingForModel } from "../../src/pricing/pricing.js";

const NOW = new Date("2026-09-02T10:00:00.000Z");
const TIMEZONE = "UTC";

function request(
  capturedAt: Date = NOW,
  overrides: Partial<CollectionRequest> = {},
): CollectionRequest {
  return {
    capturedAt,
    windows: Object.values(createUsageWindows(capturedAt, TIMEZONE)),
    ...overrides,
  };
}

function statsResult(window: UsageWindow): OpenCodeSessionStats {
  const totals = toUsageTotals({
    input: 1,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
  return {
    requestedWindow: window,
    reportedRange: {
      from: new Date(window.from.getTime()),
      to: new Date(window.to.getTime()),
      timezone: window.timezone,
    },
    totals,
  };
}

function keyFor(window: { readonly from: Date; readonly to: Date }): string {
  return `${window.from.getTime()}:${window.to.getTime()}`;
}

function isAggregateWindow(window: UsageWindow): boolean {
  const aggregate = createUsageWindows(NOW, TIMEZONE)[window.kind];
  return aggregate.from.getTime() === window.from.getTime() &&
    aggregate.to.getTime() === window.to.getTime();
}

class RecordingStatsTransport implements OpenCodeTransport {
  readonly calls: Array<{ readonly window: UsageWindow; readonly project?: string; readonly key: string }> = [];
  fingerprint = "fp-1";
  projects: ReadonlyArray<{
    readonly id: string;
    readonly canonical: string;
    readonly lastActiveAt?: Date;
  }> = [];
  activeProjectIds: ReadonlySet<string> | undefined;
  delayMs = 0;
  activeTrends = 0;
  maxActiveTrends = 0;
  activeProjects = 0;
  maxActiveProjects = 0;

  async getHealth(): Promise<{ version: string; fingerprint: string }> {
    return { version: "test", fingerprint: this.fingerprint };
  }

  async listProjects(): Promise<ReadonlyArray<{ readonly id: string; readonly canonical: string }>> {
    return this.projects;
  }

  async getSessionStats(
    window: UsageWindow,
    options?: StatsRequestOptions,
  ): Promise<OpenCodeSessionStats> {
    const project = options?.project;
    this.calls.push({
      window,
      ...(project === undefined ? {} : { project }),
      key: keyFor(window),
    });
    const aggregate = isAggregateWindow(window);
    const projectCall = project !== undefined;
    if (!aggregate) {
      if (projectCall) {
        this.activeProjects += 1;
        this.maxActiveProjects = Math.max(this.maxActiveProjects, this.activeProjects);
      } else {
        this.activeTrends += 1;
        this.maxActiveTrends = Math.max(this.maxActiveTrends, this.activeTrends);
      }
    }
    try {
      if (this.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      }
      if (
        project !== undefined &&
        this.activeProjectIds !== undefined &&
        !this.activeProjectIds.has(project)
      ) {
        return {
          ...statsResult(window),
          totals: toUsageTotals({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
        };
      }
      return statsResult(window);
    } finally {
      if (!aggregate) {
        if (projectCall) this.activeProjects -= 1;
        else this.activeTrends -= 1;
      }
    }
  }

  async listSessions() {
    return { sessions: [], nextCursor: null };
  }

  async listMessages() {
    return { messages: [], nextCursor: null };
  }
}

class CancellableStatsTransport implements OpenCodeTransport {
  async getHealth(): Promise<{ version: string; fingerprint: string }> {
    return { version: "test", fingerprint: "fp-cancel" };
  }

  async getSessionStats(
    window: UsageWindow,
    options?: StatsRequestOptions,
  ): Promise<OpenCodeSessionStats> {
    if (isAggregateWindow(window)) return statsResult(window);
    return await new Promise<OpenCodeSessionStats>((_resolve, reject) => {
      const signal = options?.signal;
      if (signal?.aborted) {
        reject(new DomainError("cancelled", "cancelled"));
        return;
      }
      signal?.addEventListener(
        "abort",
        () => reject(new DomainError("cancelled", "cancelled")),
        { once: true },
      );
    });
  }

  async listSessions() {
    return { sessions: [], nextCursor: null };
  }

  async listMessages() {
    return { messages: [], nextCursor: null };
  }
}

test(
  "trend and project stats concurrency is capped at 16 and 8 and runs in parallel",
  { timeout: 5_000 },
  async () => {
    const transport = new RecordingStatsTransport();
    transport.projects = Array.from({ length: 12 }, (_, index) => ({
      id: `project-${index}`,
      canonical: `project-${index}`,
    }));
    transport.delayMs = 1;

    const result = await new OpenCodeStatsSource(transport).collect(request());

    assert.equal(result.trendsByWindow?.day?.length, 576);
    assert.equal(result.projectsByWindow?.hour?.length, 12);
    assert.equal(transport.maxActiveTrends, 16);
    assert.equal(transport.maxActiveProjects, 8);
    assert.ok(transport.maxActiveTrends > 4);
    assert.ok(transport.maxActiveProjects > 4);
    assert.deepEqual(
      result.projectSplitsByRange?.map((range) => (range.to.getTime() - range.from.getTime()) / 60_000),
      [15, 30, 120, 300],
    );
  },
);

test("project stats query only active projects outside the discovery window", async () => {
  const transport = new RecordingStatsTransport();
  transport.projects = Array.from({ length: 8 }, (_, index) => ({
    id: `project-${index}`,
    canonical: `project-${index}`,
  }));
  transport.activeProjectIds = new Set(["project-1", "project-3"]);

  const result = await new OpenCodeStatsSource(transport).collect(request());

  const projectCalls = transport.calls.filter((call) => call.project !== undefined);
  // Month discovery queries all 8 projects once; hour/day/week + 4 derived
  // ranges query only the 2 active projects.
  assert.equal(projectCalls.length, 8 + 7 * 2);
  assert.equal(result.projectsByWindow?.month?.length, 2);
  assert.equal(result.projectsByWindow?.day?.length, 2);
  assert.equal(result.projectSplitsByRange?.length, 4);
  assert.equal(
    projectCalls.some((call) => call.window.kind !== "month" && call.project === "project-0"),
    false,
  );
});

test("project discovery skips projects whose last activity is outside the range", async () => {
  const transport = new RecordingStatsTransport();
  transport.projects = [
    ...Array.from({ length: 6 }, (_, index) => ({
      id: `recent-${index}`,
      canonical: `recent-${index}`,
      lastActiveAt: new Date(NOW.getTime() - 60 * 60 * 1000),
    })),
    {
      id: "stale-month",
      canonical: "stale-month",
      lastActiveAt: new Date(NOW.getTime() - 10 * 24 * 60 * 60 * 1000),
    },
    {
      id: "stale-all",
      canonical: "stale-all",
      lastActiveAt: new Date(NOW.getTime() - 60 * 24 * 60 * 60 * 1000),
    },
  ];

  const result = await new OpenCodeStatsSource(transport).collect(request());
  const projectCalls = transport.calls.filter((call) => call.project !== undefined);

  // stale-all is older than month + 24h margin: never queried.
  assert.equal(projectCalls.some((call) => call.project === "stale-all"), false);
  // stale-month is queried once for month discovery, never for narrower windows.
  assert.equal(projectCalls.filter((call) => call.project === "stale-month").length, 1);
  assert.equal(
    projectCalls.some((call) => call.project === "stale-month" && call.window.kind !== "month"),
    false,
  );
  assert.equal(result.projectsByWindow?.month?.length, 7);
  assert.equal(result.projectsByWindow?.day?.length, 6);
});

test(
  "trend cache reuses historical aligned buckets, fetches recent buckets, and skips future buckets",
  { timeout: 5_000 },
  async () => {
    const transport = new RecordingStatsTransport();
    const source = new OpenCodeStatsSource(transport);
    const first = await source.collect(request(NOW, { project: "proj-a" }));
    const firstCallCount = transport.calls.length;
    const cache = first.statsTrendCache;
    assert.ok(cache !== undefined);

    const futureDayRange = {
      from: new Date("2026-09-02T10:10:00.000Z"),
      to: new Date("2026-09-02T10:12:30.000Z"),
    };
    const futureDayKey = keyFor(futureDayRange);
    assert.equal(transport.calls.some((call) => call.key === futureDayKey), false);
    assert.equal(first.trendsByWindow?.day?.length, 576);
    const futureBucket = first.trendsByWindow?.day?.find((bucket) => keyFor(bucket) === futureDayKey);
    assert.ok(futureBucket !== undefined);
    assert.equal(futureBucket.totals.recorded_total, 0);
    assert.equal(futureBucket.models, undefined);
    assert.equal(futureBucket.providers, undefined);
    assert.equal(
      cache.trendsByWindow?.day?.some((bucket) => bucket.from.getTime() >= NOW.getTime()),
      false,
    );

    transport.calls.length = 0;
    const later = new Date(NOW.getTime() + 15 * 60 * 1000);
    const second = await source.collect(
      request(later, { project: "proj-a", statsTrendCache: cache }),
    );
    const secondCallCount = transport.calls.length;
    assert.ok(
      secondCallCount < firstCallCount / 2,
      `expected far fewer calls: second=${secondCallCount} first=${firstCallCount}`,
    );

    const historicalDayKey = keyFor({
      from: new Date("2026-09-02T09:00:00.000Z"),
      to: new Date("2026-09-02T09:02:30.000Z"),
    });
    assert.equal(transport.calls.some((call) => call.key === historicalDayKey), false);
    const historicalBucket = second.trendsByWindow?.day?.find(
      (bucket) => keyFor(bucket) === historicalDayKey,
    );
    assert.equal(historicalBucket?.totals.recorded_total, 1);

    const recentHourKey = keyFor({
      from: new Date("2026-09-02T10:00:00.000Z"),
      to: new Date("2026-09-02T10:00:15.000Z"),
    });
    assert.equal(transport.calls.some((call) => call.key === recentHourKey), true);
    const recentHourBucket = second.trendsByWindow?.hour?.find(
      (bucket) => keyFor(bucket) === recentHourKey,
    );
    assert.equal(recentHourBucket?.totals.recorded_total, 1);

    // A bucket synthesized to zeros while still in the future is not cached,
    // so once it becomes historical it is fetched instead of reused as zero.
    assert.equal(transport.calls.some((call) => call.key === futureDayKey), true);
    const nowHistoricalBucket = second.trendsByWindow?.day?.find(
      (bucket) => keyFor(bucket) === futureDayKey,
    );
    assert.equal(nowHistoricalBucket?.totals.recorded_total, 1);

    const futureSecondKey = keyFor({
      from: new Date("2026-09-02T10:15:00.000Z"),
      to: new Date("2026-09-02T10:17:30.000Z"),
    });
    const futureSecondBucket = second.trendsByWindow?.day?.find(
      (bucket) => keyFor(bucket) === futureSecondKey,
    );
    assert.equal(futureSecondBucket?.totals.recorded_total, 0);
    assert.equal(second.trendsByWindow?.day?.length, 576);
    assert.equal(
      second.statsTrendCache?.trendsByWindow?.day?.some(
        (bucket) => bucket.from.getTime() >= later.getTime(),
      ),
      false,
    );
    assert.equal(second.statsTrendCache?.capturedAt.toISOString(), later.toISOString());
  },
);

test(
  "trend cache is ignored on fingerprint or project mismatch",
  { timeout: 5_000 },
  async () => {
    const transport = new RecordingStatsTransport();
    const source = new OpenCodeStatsSource(transport);
    const first = await source.collect(request(NOW, { project: "proj-a" }));
    const cache = first.statsTrendCache;
    assert.ok(cache !== undefined);

    const later = new Date(NOW.getTime() + 15 * 60 * 1000);
    const historicalDayKey = keyFor({
      from: new Date("2026-09-02T09:00:00.000Z"),
      to: new Date("2026-09-02T09:02:30.000Z"),
    });

    transport.calls.length = 0;
    transport.fingerprint = "fp-2";
    const fingerprintMismatch = await source.collect(
      request(later, { project: "proj-a", statsTrendCache: cache }),
    );
    assert.equal(transport.calls.some((call) => call.key === historicalDayKey), true);
    assert.equal(fingerprintMismatch.statsTrendCache?.fingerprint, "fp-2");

    transport.calls.length = 0;
    transport.fingerprint = "fp-1";
    const projectMismatch = await source.collect(
      request(later, { project: "proj-b", statsTrendCache: cache }),
    );
    assert.equal(transport.calls.some((call) => call.key === historicalDayKey), true);
    assert.equal(projectMismatch.statsTrendCache?.project, "proj-b");
  },
);

test("cached buckets are repriced with current pricing", async () => {
  const window = createUsageWindow("hour", NOW, TIMEZONE);
  const planned = createUsageTrendBuckets(window)[0]!;
  const totals = toUsageTotals({
    input: 1_000_000,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
  const cachedBucket: UsageTrendBucket = {
    label: planned.label,
    from: planned.from,
    to: planned.to,
    totals,
    models: [{ name: "openai/gpt-5", provider: "openai", totals, cost: 999 }],
    providers: [{ name: "openai", totals, cost: 999 }],
  };
  const cache: StatsTrendCache = {
    fingerprint: "fp-1",
    capturedAt: NOW,
    trendsByWindow: { hour: [cachedBucket] },
  };
  const transport = new RecordingStatsTransport();
  const result = await new OpenCodeStatsSource(transport).collect({
    capturedAt: NOW,
    windows: [window],
    statsTrendCache: cache,
  });

  const pricing = pricingForModel("openai/gpt-5");
  assert.ok(pricing !== undefined);
  const expected = costForTokens(totals, pricing);
  assert.equal(result.trendsByWindow?.hour?.[0]?.models?.[0]?.cost, expected);
  assert.equal(result.trendsByWindow?.hour?.[0]?.providers?.[0]?.cost, expected);
  assert.notEqual(result.trendsByWindow?.hour?.[0]?.models?.[0]?.cost, 999);
});

test(
  "stats source cancellation rejects promptly through the shared limiter",
  { timeout: 2_000 },
  async () => {
    const transport = new CancellableStatsTransport();
    const controller = new AbortController();
    const startedAt = Date.now();
    const collecting = new OpenCodeStatsSource(transport).collect(
      request(NOW, { signal: controller.signal }),
    );
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(
      collecting,
      (error: unknown) => error instanceof DomainError && error.code === "cancelled",
    );
    assert.ok(Date.now() - startedAt < 1_000);
  },
);
