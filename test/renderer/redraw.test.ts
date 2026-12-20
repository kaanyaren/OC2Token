import assert from "node:assert/strict";
import test from "node:test";
import {
  ANSI,
  StableRedraw,
  cursorTo,
  renderInPlace,
  synchronizedOutputSupported,
  terminalCleanup,
} from "../../src/output/index.js";

const ENABLED = { isTTY: true, ansi: true, color: false } as const;

test("first frame paints all rows with cursor addressing and no full-screen clear", () => {
  const redraw = new StableRedraw();
  const frame = redraw.render("alpha\nbeta", ENABLED);
  assert.equal(frame, `${cursorTo(1, 1)}${ANSI.clearLine}alpha${cursorTo(2, 1)}${ANSI.clearLine}beta`);
  assert.ok(!frame.includes("\u001b[2J"));
  assert.ok(!frame.endsWith("\n"));
  assert.equal(redraw.lineCount, 2);
});

test("unchanged and changed frames emit only changed rows", () => {
  const redraw = new StableRedraw();
  redraw.render("alpha\nbeta\ngamma", ENABLED);
  assert.equal(redraw.render("alpha\nbeta\ngamma", ENABLED), "");
  const changed = redraw.render("alpha\nBETA\ngamma", ENABLED);
  assert.equal(changed, `${cursorTo(2, 1)}${ANSI.clearLine}BETA`);
  assert.ok(!changed.includes("alpha"));
  assert.ok(!changed.includes("gamma"));
});

test("shrinking line count clears removed trailing rows", () => {
  const redraw = new StableRedraw();
  redraw.render("one\ntwo\nthree", ENABLED);
  const frame = redraw.render("one", ENABLED);
  assert.equal(frame, `${cursorTo(2, 1)}${ANSI.clearLine}${cursorTo(3, 1)}${ANSI.clearLine}`);
  assert.equal(redraw.lineCount, 1);
});

test("synchronized wrapper appears only when enabled and frames are non-empty", () => {
  const plain = new StableRedraw();
  const plainFrame = plain.render("one\ntwo", ENABLED);
  assert.ok(!plainFrame.includes(ANSI.syncBegin));
  assert.ok(!plainFrame.includes(ANSI.syncEnd));

  const synced = new StableRedraw();
  const first = synced.render("one\ntwo", { ...ENABLED, synchronized: true });
  assert.ok(first.startsWith(ANSI.syncBegin));
  assert.ok(first.endsWith(ANSI.syncEnd));
  assert.ok(first.includes(`${cursorTo(1, 1)}${ANSI.clearLine}one`));
  assert.equal(synced.render("one\ntwo", { ...ENABLED, synchronized: true }), "");
  const changed = synced.render("one\nTWO", { ...ENABLED, synchronized: true });
  assert.equal(changed, `${ANSI.syncBegin}${cursorTo(2, 1)}${ANSI.clearLine}TWO${ANSI.syncEnd}`);
});

test("cleanup returns terminal cleanup and resets tracked buffers", () => {
  const redraw = new StableRedraw();
  const first = redraw.render("one\ntwo", ENABLED);
  const cleanup = redraw.cleanup(ENABLED);
  assert.equal(cleanup, terminalCleanup(ENABLED));
  assert.equal(redraw.lineCount, 0);
  assert.equal(redraw.render("one\ntwo", ENABLED), first);

  redraw.render("one\ntwo", ENABLED);
  redraw.reset();
  assert.equal(redraw.lineCount, 0);
  assert.equal(redraw.render("one\ntwo", ENABLED), first);
});

test("ANSI disabled renders raw content", () => {
  const redraw = new StableRedraw();
  assert.equal(redraw.render("plain", { isTTY: false, ansi: false }), "plain");
});

test("synchronizedOutputSupported honors override and terminal heuristics", () => {
  assert.equal(synchronizedOutputSupported({}), true);
  assert.equal(synchronizedOutputSupported({ TERM: "xterm-256color" }), true);
  assert.equal(synchronizedOutputSupported({ TERM: "dumb" }), false);
  assert.equal(synchronizedOutputSupported({ TMUX: "1" }), false);
  assert.equal(synchronizedOutputSupported({ STY: "1" }), false);
  assert.equal(synchronizedOutputSupported({ ZELLIJ: "1" }), false);
  assert.equal(synchronizedOutputSupported({ SSH_CONNECTION: "1" }), false);
  assert.equal(synchronizedOutputSupported({ SSH_TTY: "/dev/ttys001" }), false);
  assert.equal(synchronizedOutputSupported({ OC2TOKEN_SYNC_OUTPUT: "1", TERM: "dumb" }), true);
  assert.equal(synchronizedOutputSupported({ OC2TOKEN_SYNC_OUTPUT: "true", TMUX: "1" }), true);
  assert.equal(synchronizedOutputSupported({ OC2TOKEN_SYNC_OUTPUT: "0" }), false);
  assert.equal(synchronizedOutputSupported({ OC2TOKEN_SYNC_OUTPUT: "false" }), false);
});

test("renderInPlace keeps legacy cursor-home behavior", () => {
  const frame = renderInPlace("one\ntwo", 3, ENABLED);
  assert.ok(frame.startsWith(ANSI.cursorHome));
  assert.ok(frame.includes(ANSI.clearLine));
  assert.ok(!frame.includes("\u001b[2J"));
});
