import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CachedUsageSource,
  UnifiedUsageSource,
  readCachedSnapshot,
} from "../../src/application.js";
import { NormalizedCacheStore, sanitizeSnapshot } from "../../src/cache/index.js";
import { RefreshCoordinator } from "../../src/dashboard/state/refresh-coordinator.js";
import type { Clock, RefreshRequest } from "../../src/dashboard/state/types.js";
import type { TimerDriver } from "../../src/dashboard/scheduler/refresh-scheduler.js";
import {
  createUsageTrendBuckets,
  createUsageWindows,
  toUsageTotals,
  type CollectionRequest,
  type CollectionResult,
  type ProviderKind,
  type StatsTrendCache,
  type UsageSource,
  type UsageWindow,
} from "../../src/domain/index.js";

const NOW = new Date("2026-09-02T10:00:00.000Z");

function windows(): ReadonlyArray<UsageWindow> {
  return Object.values(createUsageWindows(NOW, "UTC"));
}

function request(): CollectionRequest {
  return { capturedAt: NOW, windows: windows() };
}

function cacheFixture(label = "fixture"): StatsTrendCache {
  const bucket = createUsageTrendBuckets(createUsageWindows(NOW, "UTC").day!)[0]!;
  const totals = toUsageTotals({ input: 5, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
  const dayBucket = { ...bucket, totals };
  return {
    fingerprint: `fixture:${label}`,
    project: `project-${label}`,
    capturedAt: new Date("2026-09-02T09:55:00.000Z"),
    trendsByWindow: { day: [dayBucket] },
    trendsByRange: [
      {
        from: new Date("2026-09-02T08:00:00.000Z"),
        to: new Date("2026-09-02T10:00:00.000Z"),
        trends: [
          {
            ...dayBucket,
            label: "2h",
            from: new Date("2026-09-02T09:30:00.000Z"),
            to: new Date("2026-09-02T09:45:00.000Z"),
          },
        ],
      },
    ],
  };
}

function resultWithCache(
  statsTrendCache: StatsTrendCache | undefined,
  source: CollectionResult["source"] = "stats",
): CollectionResult {
  const totals = toUsageTotals({ input: 10, output: 2, reasoning: 1, cacheRead: 0, cacheWrite: 0 });
  return {
    capturedAt: NOW,
    windows: windows(),
    source,
    records: [],
    totalsByWindow: { hour: totals, day: totals, week: totals, month: totals },
    coverage: {
      complete: true,
      sessionsDiscovered: 0,
      sessionsScanned: 0,
      sessionsSkipped: 0,
      pagesRead: 0,
      jobsRetried: 0,
      provisionalMessages: 0,
      errors: [],
    },
    ...(statsTrendCache === undefined ? {} : { statsTrendCache }),
  };
}

function sourceReturning(result: CollectionResult): UsageSource {
  return { collect: async () => result };
}

async function withDirectory<T>(callback: (directory: string) => Promise<T>): Promise<T> {
  const directory = await fs.mkdtemp(join(tmpdir(), "oc2token-stats-cache-"));
  try {
    return await callback(directory);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test("CachedUsageSource persists statsTrendCache and readCachedSnapshot restores dates", async () => {
  await withDirectory(async (directory) => {
    const cache = cacheFixture();
    const store = new NormalizedCacheStore(directory);
    const collected = await new CachedUsageSource(sourceReturning(resultWithCache(cache)), store).collect(
      request(),
    );

    assert.equal(
      collected.coverage.errors.find((error) => error.code === "cache-unavailable"),
      undefined,
    );
    assert.deepEqual(collected.statsTrendCache, cache);

    const restored = await readCachedSnapshot(directory);
    assert.ok(restored.snapshot);
    assert.deepEqual(restored.snapshot.statsTrendCache, cache);
    assert.ok(restored.snapshot.statsTrendCache?.capturedAt instanceof Date);
    assert.ok(restored.snapshot.statsTrendCache?.trendsByWindow?.day?.[0]?.from instanceof Date);
    assert.ok(restored.snapshot.statsTrendCache?.trendsByRange?.[0]?.from instanceof Date);
    assert.ok(restored.snapshot.statsTrendCache?.trendsByRange?.[0]?.trends[0]?.from instanceof Date);
  });
});

test("sanitizeSnapshot accepts statsTrendCache and encodes its dates", () => {
  const cache = cacheFixture();
  const sanitized = sanitizeSnapshot(cache) as {
    readonly capturedAt?: { readonly $oc2Date?: string };
    readonly fingerprint?: string;
  };
  assert.equal(sanitized.fingerprint, "fixture:fixture");
  assert.equal(sanitized.capturedAt?.$oc2Date, "2026-09-02T09:55:00.000Z");
});

test("UnifiedUsageSource preserves statsTrendCache supplied by opencode", async () => {
  const cache = cacheFixture();
  const unified = new UnifiedUsageSource(
    sourceReturning(resultWithCache(cache)),
    sourceReturning(resultWithCache(undefined, "codex")),
    sourceReturning(resultWithCache(undefined, "antigravity")),
  );

  const result = await unified.collect(request());
  assert.deepEqual(result.statsTrendCache, cache);
});

test("UnifiedUsageSource drops statsTrendCache when opencode lacks it or is absent", async () => {
  const codexCache = cacheFixture("codex");
  const withoutOpencodeCache = new UnifiedUsageSource(
    sourceReturning(resultWithCache(undefined)),
    sourceReturning(resultWithCache(codexCache, "codex")),
    sourceReturning(resultWithCache(undefined, "antigravity")),
  );
  assert.equal((await withoutOpencodeCache.collect(request())).statsTrendCache, undefined);

  const opencodeAbsent = new UnifiedUsageSource(
    {
      collect: async () => {
        throw new Error("opencode should not be collected");
      },
    },
    sourceReturning(resultWithCache(codexCache, "codex")),
    sourceReturning(resultWithCache(undefined, "antigravity")),
    { filterProviders: new Set<ProviderKind>(["codex", "antigravity"]) },
  );
  assert.equal((await opencodeAbsent.collect(request())).statsTrendCache, undefined);
});

class FakeClock implements Clock {
  wall = new Date("2026-01-05T12:00:00.000Z");
  monotonic = 0;

  wallNow(): Date {
    return new Date(this.wall.getTime());
  }

  monotonicNow(): number {
    return this.monotonic;
  }
}

class FakeTimers implements TimerDriver {
  private nextID = 1;

  setTimeout(): number {
    return this.nextID++;
  }

  clearTimeout(): void {}
}

test("RefreshCoordinator forwards statsTrendCache from initial snapshot and previous snapshot", async () => {
  const clock = new FakeClock();
  const timers = new FakeTimers();
  const initialCache = cacheFixture("initial");
  const liveCache = cacheFixture("live");
  const requests: RefreshRequest[] = [];
  let calls = 0;
  const source: UsageSource = {
    collect: async (req) => {
      requests.push(req as RefreshRequest);
      calls += 1;
      return resultWithCache(calls === 1 ? liveCache : undefined);
    },
  };
  const coordinator = new RefreshCoordinator({
    source,
    clock,
    timezone: "UTC",
    refreshIntervalSeconds: 300,
    timers,
    initialSnapshot: resultWithCache(initialCache),
  });

  const initial = await coordinator.start();
  assert.equal(initial.kind, "committed");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.statsTrendCache, initialCache);

  const second = await coordinator.refresh();
  assert.equal(second.kind, "committed");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1]?.statsTrendCache, liveCache);
});

test("RefreshCoordinator omits statsTrendCache when previous snapshot has none", async () => {
  const clock = new FakeClock();
  const timers = new FakeTimers();
  const requests: RefreshRequest[] = [];
  const source: UsageSource = {
    collect: async (req) => {
      requests.push(req as RefreshRequest);
      return resultWithCache(undefined);
    },
  };
  const coordinator = new RefreshCoordinator({
    source,
    clock,
    timezone: "UTC",
    refreshIntervalSeconds: 0,
    timers,
  });

  await coordinator.start();
  await coordinator.refresh();
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.statsTrendCache, undefined);
  assert.equal(requests[1]?.statsTrendCache, undefined);
});
