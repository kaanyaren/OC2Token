import assert from "node:assert/strict";
import test from "node:test";
import {
  TpsAggregator,
  createCompositeLiveTpsMeter,
  createLiveTpsMeter,
  type LiveTpsEvent,
  type LiveTpsMeter,
} from "../../src/opencode/live.js";

const NOW = 1_000_000;

function event(type: string, data?: Record<string, unknown>): LiveTpsEvent {
  return { type, data };
}

function text(sessionID: string, length: number, type = "session.text.delta"): LiveTpsEvent {
  return event(type, { sessionID, delta: "x".repeat(length) });
}

test("sums heuristic tokens across sessions in the same window", () => {
  const aggregator = new TpsAggregator();

  aggregator.ingest(text("session-a", 40), NOW);
  aggregator.ingest(text("session-b", 40, "session.reasoning.delta"), NOW);

  assert.deepEqual(aggregator.snapshot(NOW), { tps: 80, activeSessions: 2 });
});

test("expires samples outside the rolling window", () => {
  const aggregator = new TpsAggregator();
  aggregator.ingest(text("session-a", 40), NOW);

  assert.deepEqual(aggregator.snapshot(NOW + 3_000), { tps: 0, activeSessions: 0 });
});

test("uses a 250ms rate window for immediate rise and decay", () => {
  const aggregator = new TpsAggregator();
  aggregator.ingest(text("session-a", 40), NOW);

  assert.deepEqual(aggregator.snapshot(NOW), { tps: 40, activeSessions: 1 });
  assert.deepEqual(aggregator.snapshot(NOW + 100), { tps: 40, activeSessions: 1 });

  const decayed = aggregator.snapshot(NOW + 500).tps;
  assert.ok(decayed > 0 && decayed < 40);
});

test("decays exponentially instead of dropping hard after token flow stops", () => {
  const aggregator = new TpsAggregator();
  aggregator.ingest(text("session-a", 40), NOW);

  assert.equal(aggregator.snapshot(NOW).tps, 40);
  const atHold = aggregator.snapshot(NOW + 250).tps;
  const atTau = aggregator.snapshot(NOW + 250 + 300).tps;
  const later = aggregator.snapshot(NOW + 1_000).tps;

  assert.equal(atHold, 40);
  assert.ok(Math.abs(atTau - 40 / Math.E) < 1e-9);
  assert.ok(later < atTau && later > 0);
  assert.equal(aggregator.snapshot(NOW + 5_000).tps, 0);
});

test("keeps sessions active through the activity window", () => {
  const aggregator = new TpsAggregator();
  aggregator.ingest(text("session-a", 40), NOW);

  assert.equal(aggregator.snapshot(NOW + 2_000).activeSessions, 1);
  assert.equal(aggregator.snapshot(NOW + 2_500).activeSessions, 1);
  assert.deepEqual(aggregator.snapshot(NOW + 2_501), { tps: 0, activeSessions: 0 });
});

test("calibrates the heuristic factor from step token counts", () => {
  const aggregator = new TpsAggregator();

  aggregator.ingest(event("session.step.started", { sessionID: "session-a" }), NOW);
  aggregator.ingest(text("session-a", 40), NOW);
  aggregator.ingest(
    event("session.step.ended", {
      sessionID: "session-a",
      tokens: { output: 20, reasoning: 0 },
    }),
    NOW,
  );

  const next = NOW + 1_000;
  aggregator.ingest(event("session.step.started", { sessionID: "session-a" }), next);
  aggregator.ingest(text("session-a", 40), next);

  assert.deepEqual(aggregator.snapshot(next + 100), { tps: 80, activeSessions: 1 });
});

test("counts completed tool input once", () => {
  const aggregator = new TpsAggregator();
  const toolData = { sessionID: "session-a", id: "tool-1", assistantMessageID: "msg-1" };

  aggregator.ingest(event("session.tool.input.ended", { ...toolData, text: "x".repeat(40) }), NOW);
  assert.deepEqual(aggregator.snapshot(NOW), { tps: 40, activeSessions: 1 });

  const streamed = new TpsAggregator();
  streamed.ingest(event("session.tool.input.delta", { ...toolData, delta: "x".repeat(40) }), NOW);
  streamed.ingest(event("session.tool.input.ended", { ...toolData, text: "x".repeat(40) }), NOW);
  assert.deepEqual(streamed.snapshot(NOW), { tps: 40, activeSessions: 1 });
});

test("session.idle removes the session", () => {
  const aggregator = new TpsAggregator();
  aggregator.ingest(text("session-a", 40), NOW);

  aggregator.ingest(event("session.idle", { sessionID: "session-a" }), NOW);

  assert.deepEqual(aggregator.snapshot(NOW), { tps: 0, activeSessions: 0 });
});

test("tracks a 10-minute average and prunes older buckets", () => {
  const aggregator = new TpsAggregator();
  aggregator.ingest(text("session-a", 40), NOW);
  assert.equal(aggregator.averageTps(NOW), 10);

  aggregator.ingest(text("session-a", 40), NOW + 10_000);
  assert.equal(aggregator.averageTps(NOW + 10_000), 2);
  assert.equal(aggregator.averageTps(NOW + 11 * 60_000), 0);
});

test("ignores malformed events", () => {
  const aggregator = new TpsAggregator();

  assert.doesNotThrow(() => {
    aggregator.ingest({ type: "session.text.delta" }, NOW);
    aggregator.ingest({ type: "session.text.delta", data: {} }, NOW);
    aggregator.ingest({ type: "session.text.delta", data: { sessionID: "session-a" } }, NOW);
    aggregator.ingest({ type: "session.tool.input.ended", data: { sessionID: "session-a" } }, NOW);
  });

  assert.deepEqual(aggregator.snapshot(NOW), { tps: 0, activeSessions: 0 });
});

test("notifies onChange only when token flow or a live session changes", () => {
  let changes = 0;
  const aggregator = new TpsAggregator(() => {
    changes += 1;
  });
  const toolData = { sessionID: "session-a", id: "tool-1", assistantMessageID: "msg-1" };

  aggregator.ingest(event("session.step.started", { sessionID: "session-a" }), NOW);
  aggregator.ingest(event("session.step.ended", { sessionID: "session-a", tokens: { output: 0 } }), NOW);
  aggregator.ingest(text("session-a", 0), NOW);
  aggregator.ingest(event("session.tool.input.ended", { ...toolData, text: "" }), NOW);
  assert.equal(changes, 0);

  aggregator.ingest(text("session-a", 40), NOW);
  assert.equal(changes, 1);

  aggregator.ingest(event("session.tool.input.ended", { ...toolData, text: "" }), NOW);
  assert.equal(changes, 1);

  aggregator.ingest(event("session.idle", { sessionID: "session-a" }), NOW);
  assert.equal(changes, 2);
  aggregator.ingest(event("session.idle", { sessionID: "session-a" }), NOW);
  assert.equal(changes, 2);
});

test("subscribe notifies on start and stop, isolates throwing listeners, and unsubscribes", () => {
  const meter = createLiveTpsMeter({ discover: async () => undefined });
  let notified = 0;
  const unsubscribeThrowing = meter.subscribe!(() => {
    throw new Error("listener failure");
  });
  const unsubscribeCounting = meter.subscribe!(() => {
    notified += 1;
  });

  assert.doesNotThrow(() => meter.start());
  assert.equal(notified, 1);
  assert.doesNotThrow(() => meter.stop());
  assert.equal(notified, 2);

  unsubscribeThrowing();
  unsubscribeCounting();
  unsubscribeCounting();
  meter.start();
  meter.stop();
  assert.equal(notified, 2);
});

test("createCompositeLiveTpsMeter sums available meters and ignores unavailable ones", () => {
  const meterA: LiveTpsMeter = {
    start() {},
    stop() {},
    snapshot: () => ({ available: true, tps: 40, activeSessions: 1, averageTps: 12 }),
  };
  const meterB: LiveTpsMeter = {
    start() {},
    stop() {},
    snapshot: () => ({ available: true, tps: 60, activeSessions: 2, averageTps: 18 }),
  };
  const unavailable: LiveTpsMeter = {
    start() {},
    stop() {},
    snapshot: () => ({ available: false, tps: 99, activeSessions: 9, averageTps: 99 }),
  };

  const composite = createCompositeLiveTpsMeter([meterA, meterB, unavailable]);
  assert.deepEqual(composite.snapshot(NOW), {
    available: true,
    tps: 100,
    activeSessions: 3,
    averageTps: 30,
  });

  const allUnavailable = createCompositeLiveTpsMeter([unavailable]);
  assert.deepEqual(allUnavailable.snapshot(NOW), {
    available: false,
    tps: 0,
    activeSessions: 0,
    averageTps: 0,
  });
});

test("createCompositeLiveTpsMeter forwards subscribe to meters that support it", () => {
  const listenersA = new Set<() => void>();
  const listenersB = new Set<() => void>();
  let unsubscribedA = 0;
  let unsubscribedB = 0;
  const meterA: LiveTpsMeter = {
    start() {},
    stop() {},
    snapshot: () => ({ available: true, tps: 40, activeSessions: 1, averageTps: 12 }),
    subscribe(listener) {
      listenersA.add(listener);
      return () => {
        unsubscribedA += 1;
        listenersA.delete(listener);
      };
    },
  };
  const meterB: LiveTpsMeter = {
    start() {},
    stop() {},
    snapshot: () => ({ available: true, tps: 60, activeSessions: 1, averageTps: 18 }),
    subscribe(listener) {
      listenersB.add(listener);
      return () => {
        unsubscribedB += 1;
        listenersB.delete(listener);
      };
    },
  };
  const unavailable: LiveTpsMeter = {
    start() {},
    stop() {},
    snapshot: () => ({ available: false, tps: 0, activeSessions: 0, averageTps: 0 }),
  };

  const composite = createCompositeLiveTpsMeter([meterA, unavailable, meterB]);
  let notified = 0;
  const listener = (): void => {
    notified += 1;
  };
  const unsubscribe = composite.subscribe!(listener);

  assert.ok(listenersA.has(listener));
  assert.ok(listenersB.has(listener));
  for (const child of listenersA) child();
  assert.equal(notified, 1);
  for (const child of listenersB) child();
  assert.equal(notified, 2);

  unsubscribe();
  assert.equal(unsubscribedA, 1);
  assert.equal(unsubscribedB, 1);
  assert.equal(listenersA.size, 0);
  assert.equal(listenersB.size, 0);
});
