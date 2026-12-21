import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createUsageRecord,
  createUsageTrendBuckets,
  createUsageWindows,
  sumUsageRecords,
  toUsageTotals,
  type CollectionRequest,
  type CollectionResult,
  type UsageSource,
} from "../../src/domain/index.js";
import { UnifiedUsageSource } from "../../src/application.js";
import { renderDashboard } from "../../src/dashboard/render/dashboard.js";

const NOW = new Date("2026-09-02T10:00:00.000Z");
function windows() {
  return Object.values(createUsageWindows(NOW, "UTC"));
}
function request(signal?: AbortSignal): CollectionRequest {
  return { capturedAt: NOW, windows: windows() as unknown as CollectionRequest["windows"], signal };
}
function sourceReturning(result: CollectionResult): UsageSource {
  return { collect: async (req) => {
    if (req.signal?.aborted) {
      const { DomainError } = await import("../../src/domain/errors.js");
      throw new DomainError("cancelled", "cancelled");
    }
    return result;
  }};
}
function delayedSource(result: CollectionResult, delayMs: number): UsageSource {
  return {
    collect: async (req) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        req.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(Object.assign(new Error("aborted"), { code: "cancelled" }));
        });
      });
      if (req.signal?.aborted) throw Object.assign(new Error("aborted"), { code: "cancelled" });
      return result;
    },
  };
}
function emptyProviderResult(source: "codex" | "antigravity"): CollectionResult;
function emptyProviderResult(source: "message-scan"): CollectionResult;
function emptyProviderResult(source: "codex" | "antigravity" | "message-scan"): CollectionResult {
  const wins = windows();
  const zero = sumUsageRecords([], wins[0]!);
  return {
    capturedAt: NOW,
    windows: wins,
    source: source as CollectionResult["source"],
    records: [],
    totalsByWindow: { hour: zero, day: zero, week: zero },
    coverage: { complete: true, sessionsDiscovered: 0, sessionsScanned: 0, sessionsSkipped: 0, pagesRead: 0, jobsRetried: 0, provisionalMessages: 0, errors: [] },
  };
}
function fixtureResult(provider: "opencode" | "codex" | "antigravity" | "pi" | "deepseek" | "freebuff" | "vibe", input: number): CollectionResult {
  const wins = windows();
  const rec = createUsageRecord({
    sessionID: `${provider}-session`,
    messageID: `${provider}-msg-${input}`,
    createdAt: new Date("2026-09-02T09:55:00.000Z"),
    model: `${provider}/model`,
    tokens: { input, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    observedAt: NOW,
    completeness: "final",
    provider,
  });
  const totals = sumUsageRecords([rec], wins[1]!);
  return {
    capturedAt: NOW,
    windows: wins,
    source: provider === "opencode" ? "message-scan" : provider,
    records: [rec],
    totalsByWindow: { hour: totals, day: totals, week: totals },
    coverage: { complete: true, sessionsDiscovered: 1, sessionsScanned: 1, sessionsSkipped: 0, pagesRead: 1, jobsRetried: 0, provisionalMessages: 0, errors: [] },
  };
}

test("UnifiedUsageSource sums all providers into unified totals and provider breakdown", async () => {
  const opencode = fixtureResult("opencode", 100);
  const codex = fixtureResult("codex", 50);
  const antigravity = fixtureResult("antigravity", 30);
  const pi = fixtureResult("pi", 20);
  const deepseek = fixtureResult("deepseek", 10);
  const unified = new UnifiedUsageSource(
    sourceReturning(opencode),
    sourceReturning(codex),
    sourceReturning(antigravity),
    sourceReturning(pi),
    sourceReturning(deepseek),
    {},
  );
  const result = await unified.collect(request());
  assert.equal(result.source, "unified");
  assert.equal(result.records.length, 5);
  assert.equal(result.totalsByWindow.day?.input, 210);
  assert.equal(result.totalsByWindow.day?.recorded_total, 215);
  // providersByWindow per window should contain 5 breakdowns
  assert.equal(result.providersByWindow?.day?.length, 5);
  const providerNames = result.providersByWindow?.day?.map((p) => p.name).sort();
  assert.deepEqual(providerNames, ["antigravity", "codex", "deepseek", "opencode", "pi"].sort());
});

test("UnifiedUsageSource renders model-derived costs for provider and project tables", async () => {
  const wins = windows();
  const rec = createUsageRecord({
    sessionID: "priced-session",
    messageID: "priced-message",
    createdAt: new Date("2026-09-02T09:55:00.000Z"),
    model: "openai/gpt-5",
    tokens: { input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    observedAt: NOW,
    completeness: "final",
    provider: "opencode",
    project: "priced-project",
  });
  const result = await new UnifiedUsageSource(
    sourceReturning({
      capturedAt: NOW,
      windows: wins,
      source: "message-scan",
      records: [rec],
      totalsByWindow: { hour: sumUsageRecords([rec], wins[0]!), day: sumUsageRecords([rec], wins[1]!), week: sumUsageRecords([rec], wins[2]!), month: sumUsageRecords([rec], wins[3]!) },
      coverage: emptyProviderResult("message-scan").coverage,
    }),
    sourceReturning(emptyProviderResult("codex")),
    sourceReturning(emptyProviderResult("antigravity")),
  ).collect(request());

  const output = renderDashboard(result, { isTTY: true, color: false, width: 100, selectedWindow: "day" });
  assert.match(output, /opencode\s+1M[\s\S]*\$1\.25/);
  assert.match(output, /priced-project\s+1M[\s\S]*\$1\.25/);
});

test("UnifiedUsageSource deterministic sorting despite random completion order", async () => {
  // Simulate three providers with different delays, but final records sorted by provider/key
  const opencode = fixtureResult("opencode", 10);
  const codex = fixtureResult("codex", 20);
  const antigravity = fixtureResult("antigravity", 30);
  const slow = delayedSource(opencode, 30);
  const fast = delayedSource(codex, 0);
  const medium = delayedSource(antigravity, 10);

  const unified = new UnifiedUsageSource(slow, fast, medium);
  const a = await unified.collect(request());
  const b = await new UnifiedUsageSource(delayedSource(antigravity, 0), delayedSource(opencode, 20), delayedSource(codex, 10)).collect(request());
  // Both should produce same sorted order by provider/key, not arrival order
  assert.deepEqual(a.records.map((r) => r.key), b.records.map((r) => r.key));
  assert.deepEqual(a.records.map((r) => r.provider), ["antigravity", "codex", "opencode"]);
  assert.deepEqual(b.records.map((r) => r.provider), ["antigravity", "codex", "opencode"]);
  // Totals identical regardless of order
  assert.deepEqual(a.totalsByWindow, b.totalsByWindow);
});

test("UnifiedUsageSource collects injected freebuff source", async () => {
  const unified = new UnifiedUsageSource(
    sourceReturning(emptyProviderResult("codex")),
    sourceReturning(emptyProviderResult("codex")),
    sourceReturning(emptyProviderResult("antigravity")),
    { freebuff: sourceReturning(fixtureResult("freebuff", 5)) },
  );
  const result = await unified.collect(request());
  assert.equal(result.source, "freebuff");
  const freebuff = result.providersByWindow?.day?.find((p) => p.name === "freebuff");
  assert.equal(freebuff?.totals.input, 5);
});

test("UnifiedUsageSource collects injected vibe source", async () => {
  const unified = new UnifiedUsageSource(
    sourceReturning(emptyProviderResult("codex")),
    sourceReturning(emptyProviderResult("codex")),
    sourceReturning(emptyProviderResult("antigravity")),
    { vibe: sourceReturning(fixtureResult("vibe", 7)) },
  );
  const result = await unified.collect(request());
  assert.equal(result.source, "vibe");
  const vibe = result.providersByWindow?.day?.find((provider) => provider.name === "vibe");
  assert.equal(vibe?.totals.input, 7);
});

test("UnifiedUsageSource filterProviders limits collection", async () => {
  const opencode = fixtureResult("opencode", 100);
  const codex = fixtureResult("codex", 50);
  const antigravity = fixtureResult("antigravity", 30);
  const filtered = new UnifiedUsageSource(sourceReturning(opencode), sourceReturning(codex), sourceReturning(antigravity), { filterProviders: new Set(["codex"]) });
  const result = await filtered.collect(request());
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]?.provider, "codex");
  assert.equal(result.totalsByWindow.day?.input, 50);
  assert.equal(result.source, "codex");
});

test("UnifiedUsageSource coverage merges errors with provider prefix and sorts deterministically", async () => {
  const failing: UsageSource = {
    collect: async () => {
      throw Object.assign(new Error("boom"), { code: "transport", message: "boom" });
    },
  };
  const opencode = fixtureResult("opencode", 10);
  // One success, one failure
  const unified = new UnifiedUsageSource(sourceReturning(opencode), failing, sourceReturning(emptyProviderResult("antigravity" as const)));
  const result = await unified.collect(request());
  assert.equal(result.coverage.complete, false);
  assert.ok(result.coverage.errors.some((e) => e.message?.includes("[codex]")));
  // Errors sorted
  const messages = result.coverage.errors.map((e) => e.message ?? "");
  const sorted = [...messages].sort();
  assert.deepEqual(messages, sorted);
});

test("UnifiedUsageSource cancellation aborts all three providers", async () => {
  const opencode = delayedSource(fixtureResult("opencode", 10), 50);
  const codex = delayedSource(fixtureResult("codex", 20), 50);
  const antigravity = delayedSource(fixtureResult("antigravity", 30), 50);
  const unified = new UnifiedUsageSource(opencode, codex, antigravity);
  const controller = new AbortController();
  const promise = unified.collect(request(controller.signal));
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(promise, (err: unknown) => {
    const e = err as { code?: string };
    return e.code === "cancelled";
  });
});

test("UnifiedUsageSource supports project filter passthrough and window union", async () => {
  const opencode = fixtureResult("opencode", 11);
  const codex = fixtureResult("codex", 22);
  // Use real windows spanning hour/day/week union - all providers filter same windows
  const unified = new UnifiedUsageSource(sourceReturning(opencode), sourceReturning(codex), sourceReturning(emptyProviderResult("antigravity" as const)));
  const req = { capturedAt: NOW, windows: windows().slice(0, 1) } as unknown as CollectionRequest;
  const result = await unified.collect(req);
  assert.ok(result.windows.length === 1);
  assert.ok(result.totalsByWindow.hour);
});

test("UnifiedUsageSource parallel oracle: serial sum equals parallel-equivalent", async () => {
  // Collect via unified vs manual sum
  const opencode = fixtureResult("opencode", 11);
  const codex = fixtureResult("codex", 22);
  const antigravity = fixtureResult("antigravity", 33);
  const unified = new UnifiedUsageSource(sourceReturning(opencode), sourceReturning(codex), sourceReturning(antigravity));
  const result = await unified.collect(request());
  for (const w of windows()) {
    const manual = sumUsageRecords(result.records, w);
    assert.deepEqual(manual, result.totalsByWindow[w.kind as keyof typeof result.totalsByWindow]);
  }
});

test("mergeTrends carries per-bucket splits from exact supplied buckets", async () => {
  const wins = windows();
  const planned = createUsageTrendBuckets(wins[0]!);
  const split = (name: string, input: number) => ({
    name,
    totals: toUsageTotals({ input, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
  });
  const statsResult: CollectionResult = {
    capturedAt: NOW,
    windows: wins,
    source: "stats",
    records: [],
    totalsByWindow: {},
    trendsByWindow: {
      hour: planned.map((bucket) => ({
        ...bucket,
        totals: toUsageTotals({ input: 10, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
        providers: [split("opencode-go", 10)],
        models: [split("space-bunny-free", 10)],
      })),
    },
    coverage: { complete: true, sessionsDiscovered: 0, sessionsScanned: 0, sessionsSkipped: 0, pagesRead: 0, jobsRetried: 0, provisionalMessages: 0, errors: [] },
  };
  const unified = new UnifiedUsageSource(
    sourceReturning(statsResult),
    sourceReturning(emptyProviderResult("codex")),
    sourceReturning(emptyProviderResult("antigravity")),
  );
  const result = await unified.collect(request());
  const buckets = result.trendsByWindow?.hour ?? [];
  assert.ok(buckets.length > 0);
  // Splits survive the merge, scaled by bucket count.
  const first = buckets[0]!;
  assert.equal(first.providers?.[0]?.name, "opencode-go");
  assert.equal(first.providers?.[0]?.totals.input, 10);
  assert.equal(first.models?.[0]?.name, "space-bunny-free");
});

test("unified result merges range-keyed trends and folds record providers", async () => {
  const wins = windows();
  const split = (name: string, input: number) => ({
    name,
    totals: toUsageTotals({ input, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
  });
  const from = new Date("2026-09-02T08:00:00.000Z");
  const to = NOW;
  const grid = createUsageTrendBuckets({ ...wins[1]!, from, to }, 75 * 1000);
  assert.equal(grid.length, 96);
  const statsResult: CollectionResult = {
    capturedAt: NOW,
    windows: wins,
    source: "stats",
    records: [],
    totalsByWindow: {},
    trendsByRange: [{
      from,
      to,
      trends: grid.map((bucket) => ({
        ...bucket,
        totals: toUsageTotals({ input: 10, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
        providers: [split("opencode-go", 10)],
      })),
    }],
    coverage: { complete: true, sessionsDiscovered: 0, sessionsScanned: 0, sessionsSkipped: 0, pagesRead: 0, jobsRetried: 0, provisionalMessages: 0, errors: [] },
  };
  const unified = new UnifiedUsageSource(
    sourceReturning(statsResult),
    sourceReturning(fixtureResult("codex", 22)),
    sourceReturning(emptyProviderResult("antigravity")),
  );
  const result = await unified.collect(request());
  assert.equal(result.trendsByRange?.length, 1);
  const trends = result.trendsByRange?.[0]?.trends ?? [];
  assert.equal(trends.length, 96);
  // The codex record at 09:55 folds into its 75s bucket; others stay stats-only.
  const hit = trends.find((bucket) =>
    bucket.from.getTime() <= new Date("2026-09-02T09:55:00.000Z").getTime() &&
    new Date("2026-09-02T09:55:00.000Z").getTime() < bucket.to.getTime());
  assert.equal(hit?.totals.input, 32);
  assert.equal(trends[0]?.totals.input, 10);
  // Per-bucket stats splits survive the merge.
  assert.equal(trends[0]?.providers?.[0]?.name, "opencode-go");
});

test("unified result merges range-keyed project splits by exact instants", async () => {
  const wins = windows();
  const split = (name: string, input: number) => ({
    name,
    totals: toUsageTotals({ input, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
  });
  const from = new Date("2026-09-02T09:45:00.000Z");
  const to = new Date("2026-09-02T10:00:00.000Z");
  const statsResult: CollectionResult = {
    capturedAt: NOW,
    windows: wins,
    source: "stats",
    records: [],
    totalsByWindow: {},
    projectSplitsByRange: [{ from, to, projects: [split("/proj/a", 100)] }],
    coverage: { complete: true, sessionsDiscovered: 0, sessionsScanned: 0, sessionsSkipped: 0, pagesRead: 0, jobsRetried: 0, provisionalMessages: 0, errors: [] },
  };
  const unified = new UnifiedUsageSource(
    sourceReturning(statsResult),
    sourceReturning(emptyProviderResult("codex")),
    sourceReturning(emptyProviderResult("antigravity")),
  );
  const result = await unified.collect(request());
  assert.equal(result.projectSplitsByRange?.length, 1);
  assert.equal(result.projectSplitsByRange?.[0]?.projects[0]?.name, "/proj/a");
  assert.equal(result.projectSplitsByRange?.[0]?.projects[0]?.totals.input, 100);
});
