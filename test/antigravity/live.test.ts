import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AgyTpsAggregator,
  createAntigravityLiveTpsMeter,
  discoverAntigravityBrainDir,
} from "../../src/antigravity/live.js";

const NOW = 1_700_000_000_000;

function stepLine(type: string, createdAtMs: number, outputTokens?: number): string {
  return JSON.stringify({
    type,
    created_at: new Date(createdAtMs).toISOString(),
    ...(outputTokens === undefined ? {} : { output_tokens: outputTokens }),
  });
}

function subscribeMeter(meter: ReturnType<typeof createAntigravityLiveTpsMeter>, listener: () => void): () => void {
  assert.ok(meter.subscribe !== undefined);
  return meter.subscribe(listener);
}

test("estimates agy TPS from PLANNER_RESPONSE output_tokens and elapsed step duration", () => {
  const aggregator = new AgyTpsAggregator();

  aggregator.ingestLine("sess-a", stepLine("GENERIC", NOW - 4_000), NOW - 4_000);
  aggregator.ingestLine("sess-a", stepLine("PLANNER_RESPONSE", NOW, 400), NOW);

  assert.deepEqual(aggregator.snapshot(NOW), { tps: 100, activeSessions: 1 });
  assert.deepEqual(aggregator.snapshot(NOW + 1_499), { tps: 100, activeSessions: 1 });
  assert.deepEqual(aggregator.snapshot(NOW + 1_500), { tps: 100, activeSessions: 1 });

  const decaying = aggregator.snapshot(NOW + 1_500 + 700);
  const expected = 100 * Math.exp(-1);
  assert.ok(Math.abs(decaying.tps - expected) < 1e-9);
  assert.equal(decaying.activeSessions, 1);

  assert.deepEqual(aggregator.snapshot(NOW + 1_500 + 7_000), { tps: 0, activeSessions: 0 });
});

test("sums concurrent agy sessions and tracks 10-minute average", () => {
  const aggregator = new AgyTpsAggregator();

  aggregator.ingestLine("sess-a", stepLine("GENERIC", NOW - 2_000), NOW - 2_000);
  aggregator.ingestLine("sess-a", stepLine("PLANNER_RESPONSE", NOW, 200), NOW);

  aggregator.ingestLine("sess-b", stepLine("USER_INPUT", NOW - 4_000), NOW - 4_000);
  aggregator.ingestLine("sess-b", stepLine("PLANNER_RESPONSE", NOW, 200), NOW);

  assert.deepEqual(aggregator.snapshot(NOW), { tps: 150, activeSessions: 2 });
  assert.equal(aggregator.averageTps(NOW), 400);
  assert.equal(aggregator.averageTps(NOW + 10_000), 40);
  assert.equal(aggregator.averageTps(NOW + 11 * 60_000), 0);
});

test("ignores malformed lines and non-positive output_tokens", () => {
  const aggregator = new AgyTpsAggregator();

  aggregator.ingestLine("sess-a", "not-json", NOW);
  aggregator.ingestLine("sess-a", JSON.stringify({ type: "PLANNER_RESPONSE", output_tokens: 0 }), NOW);
  aggregator.ingestLine("sess-a", JSON.stringify({ type: "PLANNER_RESPONSE", output_tokens: -5 }), NOW);
  aggregator.ingestLine("", stepLine("PLANNER_RESPONSE", NOW, 100), NOW);

  assert.deepEqual(aggregator.snapshot(NOW), { tps: 0, activeSessions: 0 });
});

test("createAntigravityLiveTpsMeter ignores pre-existing history and tails new lines", async () => {
  const root = mkdtempSync(join(tmpdir(), "oc2-agy-live-"));
  try {
    const brainDir = join(root, ".gemini", "antigravity-cli", "brain");
    const sessDir = join(brainDir, "sess-1", ".system_generated", "logs");
    mkdirSync(sessDir, { recursive: true });
    const transcript = join(sessDir, "transcript.jsonl");

    // Pre-existing historical line should not spike live TPS on start.
    writeFileSync(transcript, stepLine("PLANNER_RESPONSE", NOW - 60_000, 5_000) + "\n");
    assert.equal(discoverAntigravityBrainDir(root), brainDir);

    let fakeNow = NOW;
    const meter = createAntigravityLiveTpsMeter({
      root,
      now: () => fakeNow,
      pollIntervalMs: 25,
    });
    let notifications = 0;
    const unsubscribe = subscribeMeter(meter, () => {
      notifications += 1;
    });
    meter.start();
    try {
      // Seed scan only announces availability, not pre-existing history.
      assert.equal(notifications, 1);
      assert.deepEqual(meter.snapshot(), {
        available: true,
        tps: 0,
        activeSessions: 0,
        averageTps: 0,
      });

      // Append a tool step and a planner response 2s later.
      appendFileSync(transcript, stepLine("GENERIC", fakeNow) + "\n");
      fakeNow += 2_000;
      appendFileSync(transcript, stepLine("PLANNER_RESPONSE", fakeNow, 300) + "\n");

      // Wait briefly for watcher or fallback poll.
      await new Promise((resolve) => setTimeout(resolve, 100));

      const snap = meter.snapshot();
      assert.equal(snap.available, true);
      assert.equal(snap.activeSessions, 1);
      assert.equal(snap.tps, 150);
      assert.ok(notifications > 1);

      unsubscribe();
      const beforeUnsubscribe = notifications;
      appendFileSync(transcript, stepLine("GENERIC", fakeNow) + "\n");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(notifications, beforeUnsubscribe);
    } finally {
      meter.stop();
      unsubscribe();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("notifies availability transitions and isolates throwing listeners", () => {
  const root = mkdtempSync(join(tmpdir(), "oc2-agy-live-"));
  try {
    const brainDir = join(root, ".gemini", "antigravity-cli", "brain");
    mkdirSync(brainDir, { recursive: true });
    const meter = createAntigravityLiveTpsMeter({
      root,
      now: () => NOW,
      pollIntervalMs: 25,
    });

    const states: boolean[] = [];
    let calls = 0;
    const unsubscribeGood = subscribeMeter(meter, () => {
      calls += 1;
      states.push(meter.snapshot().available);
    });
    const unsubscribeThrow = subscribeMeter(meter, () => {
      throw new Error("listener failure");
    });

    meter.start();
    try {
      assert.equal(calls, 1);
      assert.deepEqual(states, [true]);

      meter.stop();
      assert.equal(calls, 2);
      assert.deepEqual(states, [true, false]);

      unsubscribeGood();
      unsubscribeThrow();
      const beforeResubscribe = calls;
      meter.start();
      meter.stop();
      assert.equal(calls, beforeResubscribe);
    } finally {
      meter.stop();
      unsubscribeGood();
      unsubscribeThrow();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
