import assert from "node:assert/strict";
import test from "node:test";
import { LiveTpsAnimation, createLiveTpsAnimation } from "../../src/dashboard/state/live-tps-animation.js";
import type { LiveTpsSnapshot } from "../../src/opencode/live.js";

function fakeMeter(initial: Partial<LiveTpsSnapshot> = {}) {
  const snapshot: LiveTpsSnapshot = {
    available: true,
    tps: 0,
    activeSessions: 0,
    averageTps: 0,
    ...initial,
  };
  return {
    snapshot,
    set(next: Partial<LiveTpsSnapshot>): void {
      Object.assign(snapshot, next);
    },
    meter: {
      snapshot(): LiveTpsSnapshot {
        return { ...snapshot };
      },
    },
  };
}

test("first sample initializes immediately and exposes only view fields", () => {
  const { meter } = fakeMeter({ tps: 42, averageTps: 40, activeSessions: 2 });
  const animation = createLiveTpsAnimation(meter);
  const view = animation.sample(1_000);
  assert.deepEqual(view, {
    available: true,
    tps: 42,
    activeSessions: 2,
    averageTps: 40,
    rateLevel: 1,
  });
  assert.deepEqual(Object.keys(view).sort(), ["activeSessions", "available", "averageTps", "rateLevel", "tps"]);
  assert.equal(animation.isActive(), false);
});

test("30fps rise from 0 to 100 is smooth, monotonic, and settles under 1s", () => {
  const { meter, set } = fakeMeter({ averageTps: 1_000 });
  const animation = new LiveTpsAnimation(meter);
  animation.sample(0);
  set({ tps: 100 });
  let previous = 0;
  let settledAt: number | undefined;
  for (let frame = 1; frame <= 60; frame += 1) {
    const now = Math.round((frame * 1_000) / 30);
    const view = animation.sample(now);
    assert.ok(Number.isFinite(view.tps));
    assert.ok(view.tps >= previous, `monotonic at frame ${frame}`);
    assert.ok(view.tps <= 100, `no overshoot at frame ${frame}`);
    previous = view.tps;
    if (frame === 3) {
      assert.ok(view.tps > 0 && view.tps < 100, "mid-rise value is interpolated");
      assert.equal(animation.isActive(), true);
    }
    if (!animation.isActive() && settledAt === undefined) {
      assert.equal(view.tps, 100);
      settledAt = now;
    }
  }
  assert.ok(settledAt !== undefined && settledAt < 1_000, `settled at ${settledAt}`);
});

test("retarget keeps position and velocity and settles smoothly", () => {
  const { meter, set } = fakeMeter();
  const animation = new LiveTpsAnimation(meter);
  animation.sample(0);
  set({ tps: 100 });
  const last = animation.sample(100).tps;
  assert.ok(last > 0 && last < 100);
  set({ tps: 20 });
  const atRetarget = animation.sample(100);
  assert.equal(atRetarget.tps, last);
  assert.equal(animation.isActive(), true);
  const next = animation.sample(130);
  assert.ok(Math.abs(next.tps - last) < 30, "no jump after retarget");
  let peak = next.tps;
  let settledAt: number | undefined;
  for (let frame = 1; frame <= 60; frame += 1) {
    const now = 100 + Math.round((frame * 1_000) / 30);
    const view = animation.sample(now);
    assert.ok(Number.isFinite(view.tps));
    peak = Math.max(peak, view.tps);
    if (!animation.isActive() && settledAt === undefined) {
      assert.equal(view.tps, 20);
      settledAt = now;
    }
  }
  assert.ok(peak > 20, "positive velocity carries past new target");
  assert.ok(settledAt !== undefined && settledAt < 2_000, `settled at ${settledAt}`);
});

test("decay to 0 is animated without snapping", () => {
  const { meter, set } = fakeMeter({ tps: 80 });
  const animation = new LiveTpsAnimation(meter);
  animation.sample(0);
  set({ tps: 0 });
  const mid = animation.sample(50);
  assert.ok(mid.tps > 0 && mid.tps < 80, "decayed but not snapped");
  assert.equal(animation.isActive(), true);
  let now = 50;
  let view = mid;
  while (animation.isActive() && now < 2_000) {
    now += 32;
    view = animation.sample(now);
  }
  assert.ok(now < 1_500, `settled at ${now}`);
  assert.equal(view.tps, 0);
  assert.equal(animation.isActive(), false);
});

test("unavailable snaps to zero and stays inactive", () => {
  const { meter, set } = fakeMeter({ tps: 60, averageTps: 60, activeSessions: 1 });
  const animation = new LiveTpsAnimation(meter);
  animation.sample(0);
  set({ tps: 90 });
  animation.sample(30);
  assert.equal(animation.isActive(), true);
  set({ available: false, tps: 90, averageTps: 60, activeSessions: 3 });
  const view = animation.sample(60);
  assert.deepEqual(view, {
    available: false,
    tps: 0,
    activeSessions: 3,
    averageTps: 60,
    rateLevel: 0,
  });
  assert.equal(animation.isActive(), false);
});

test("rateLevel buckets match avg>0 and avg=0 rules", () => {
  const cases: Array<{ tps: number; averageTps: number; level: number }> = [
    { tps: 124, averageTps: 100, level: 1 },
    { tps: 125, averageTps: 100, level: 2 },
    { tps: 75, averageTps: 100, level: 1 },
    { tps: 74, averageTps: 100, level: 0 },
    { tps: 50, averageTps: 0, level: 1 },
    { tps: 10, averageTps: 0, level: 1 },
    { tps: 9.9, averageTps: 0, level: 0 },
    { tps: 50.1, averageTps: 0, level: 2 },
    { tps: 60, averageTps: -5, level: 2 },
  ];
  for (const item of cases) {
    const { meter } = fakeMeter({ tps: item.tps, averageTps: item.averageTps });
    const animation = new LiveTpsAnimation(meter);
    assert.equal(animation.sample(0).rateLevel, item.level, JSON.stringify(item));
  }
});

test("rateLevel interpolates smoothly mid-transition and settles", () => {
  const { meter, set } = fakeMeter({ tps: 60, averageTps: 0 });
  const animation = new LiveTpsAnimation(meter);
  assert.equal(animation.sample(0).rateLevel, 2);
  set({ tps: 0 });
  const mid = animation.sample(50);
  assert.ok(mid.rateLevel > 0 && mid.rateLevel < 2, `mid=${mid.rateLevel}`);
  assert.equal(animation.isActive(), true);
  let now = 50;
  let view = mid;
  while (animation.isActive() && now < 2_000) {
    now += 32;
    view = animation.sample(now);
  }
  assert.ok(now < 1_500, `settled at ${now}`);
  assert.equal(view.rateLevel, 0);
  assert.equal(animation.isActive(), false);
});

test("same, backward, and NaN timestamps are safe and add no motion", () => {
  const { meter, set } = fakeMeter();
  const animation = new LiveTpsAnimation(meter);
  animation.sample(1_000);
  set({ tps: 100 });
  const first = animation.sample(1_030);
  assert.ok(first.tps > 0);
  const repeated = animation.sample(1_030);
  assert.deepEqual(repeated, first);
  const backward = animation.sample(900);
  assert.deepEqual(backward, first);
  const notANumber = animation.sample(Number.NaN);
  assert.deepEqual(notANumber, first);
  assert.ok(Number.isFinite(notANumber.tps) && Number.isFinite(notANumber.rateLevel));
  assert.equal(animation.isActive(), true);

  animation.reset();
  const reset = animation.sample(2_000);
  assert.equal(reset.tps, 100);
  assert.equal(animation.isActive(), false);
});
