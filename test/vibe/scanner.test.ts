import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createUsageWindows } from "../../src/domain/index.js";
import { collectVibe, defaultVibeSessionsDirectory, discoverVibeSessionFiles } from "../../src/vibe/index.js";

const NOW = new Date("2026-12-21T20:00:00.000Z");
const CREATED_AT = new Date("2026-12-21T19:00:00.000Z");

function request() {
  return { capturedAt: NOW, windows: Object.values(createUsageWindows(NOW, "UTC")) };
}

async function withTempRoot(callback: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(join(tmpdir(), "oc2token-vibe-test-"));
  try {
    await callback(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function writeSession(
  root: string,
  id: string,
  meta: Record<string, unknown>,
  journal: readonly unknown[] = [],
): Promise<string> {
  const directory = join(root, "unified", id);
  await fs.mkdir(join(directory, "journal"), { recursive: true });
  await fs.writeFile(join(directory, "meta.json"), JSON.stringify(meta), "utf8");
  await fs.writeFile(
    join(directory, "journal", "0000000000000001.jsonl"),
    journal.map((entry) => JSON.stringify(entry)).join("\n") + (journal.length > 0 ? "\n" : ""),
    "utf8",
  );
  return directory;
}

test("defaultVibeSessionsDirectory honors VIBE_HOME and discovery finds unified sessions", async () => {
  const previous = process.env.VIBE_HOME;
  try {
    await withTempRoot(async (root) => {
      process.env.VIBE_HOME = root;
      assert.equal(defaultVibeSessionsDirectory(), join(root, "logs", "session"));
      const sessionsRoot = join(root, "logs", "session");
      await writeSession(sessionsRoot, "session-one", { session_id: "session-one" });
      assert.deepEqual(discoverVibeSessionFiles(sessionsRoot), [
        join(sessionsRoot, "unified", "session-one", "meta.json"),
      ]);
    });
  } finally {
    if (previous === undefined) delete process.env.VIBE_HOME;
    else process.env.VIBE_HOME = previous;
  }
});

test("collectVibe reads completion usage once and normalizes Vibe token subsets", async () => {
  await withTempRoot(async (root) => {
    const usage = {
      input_tokens: 1_000,
      output_tokens: 100,
      total_tokens: 1_100,
      cached_input_tokens: 200,
      cache_write_tokens: 50,
      reasoning_tokens: 40,
    };
    await writeSession(
      root,
      "session-one",
      {
        session_id: "session-one",
        start_time: "2026-12-21T18:00:00.000Z",
        end_time: "2026-12-21T19:30:00.000Z",
        config: { model_name: "mistral-test" },
        repository_root: "/repo/vibe",
        token_usage: {
          input_tokens: 1_000,
          output_tokens: 100,
          total_tokens: 1_100,
          cached_input_tokens: 200,
        },
      },
      [
        {
          type: "projection_delta",
          sequence: 10,
          payload: {
            delta: [
              {
                entry: {
                  id: "assistant-action-one",
                  type: "message",
                  createdAt: CREATED_AT.getTime(),
                  turnId: "turn-one",
                },
              },
            ],
          },
        },
        {
          type: "action_result",
          sequence: 11,
          payload: {
            action_id: "action-one",
            result: { type: "completion_succeeded", result: { usage } },
          },
        },
        {
          type: "core_input",
          sequence: 12,
          payload: {
            input: {
              command: {
                action_id: "action-one",
                result: { type: "completion_succeeded", result: { usage } },
              },
            },
          },
        },
        {
          type: "action_result",
          sequence: 13,
          payload: {
            action_id: "action-one",
            result: { type: "completion_succeeded", result: { usage } },
          },
        },
      ],
    );

    const result = await collectVibe(request(), root);

    assert.equal(result.source, "vibe");
    assert.equal(result.records.length, 1);
    const record = result.records[0]!;
    assert.equal(record.provider, "vibe");
    assert.equal(record.sessionID, "session-one");
    assert.equal(record.messageID, "action-one");
    assert.equal(record.model, "mistral-test");
    assert.equal(record.project, "/repo/vibe");
    assert.equal(record.createdAt.getTime(), CREATED_AT.getTime());
    // Vibe includes cached/cache-written input in input_tokens and reasoning in output_tokens.
    assert.equal(record.input, 750);
    assert.equal(record.output, 60);
    assert.equal(record.reasoning, 40);
    assert.equal(record.cacheRead, 200);
    assert.equal(record.cacheWrite, 50);
    assert.equal(record.recorded_total, 1_100);
    assert.equal(result.totalsByWindow.day?.recorded_total, 1_100);
    assert.equal(result.coverage.complete, true);
  });
});

test("collectVibe reconciles a cumulative snapshot baseline with action usage", async () => {
  await withTempRoot(async (root) => {
    const initial = {
      input_tokens: 100,
      output_tokens: 20,
      total_tokens: 120,
      cached_input_tokens: 20,
    };
    const completion = {
      input_tokens: 300,
      output_tokens: 30,
      total_tokens: 330,
      cached_input_tokens: 100,
      reasoning_tokens: 10,
    };
    await writeSession(
      root,
      "session-reconciled",
      {
        session_id: "session-reconciled",
        start_time: "2026-12-21T18:00:00.000Z",
        end_time: "2026-12-21T19:00:00.000Z",
        config: { model_name: "mistral-test" },
        token_usage: initial,
      },
      [
        {
          type: "projection_delta",
          sequence: 1,
          payload: {
            delta: [
              {
                state: {
                  session: {
                    tokenUsage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 20, totalTokens: 120 },
                    updatedAt: Date.parse("2026-12-21T18:30:00.000Z"),
                  },
                },
              },
            ],
          },
        },
        {
          type: "action_result",
          sequence: 2,
          payload: { action_id: "action-one", result: { result: { usage: completion } } },
        },
        {
          type: "projection_delta",
          sequence: 3,
          payload: {
            delta: [
              {
                state: {
                  session: {
                    tokenUsage: { inputTokens: 400, outputTokens: 50, cachedInputTokens: 120, totalTokens: 450 },
                    updatedAt: Date.parse("2026-12-21T19:30:00.000Z"),
                  },
                },
              },
            ],
          },
        },
      ],
    );

    const result = await collectVibe(request(), root);
    assert.equal(result.records.length, 2);
    const action = result.records.find((record) => record.messageID === "action-one");
    assert.equal(action?.createdAt.toISOString(), "2026-12-21T19:30:00.000Z");
    const totals = result.totalsByWindow.day!;
    assert.equal(totals.input, 280);
    assert.equal(totals.output, 40);
    assert.equal(totals.reasoning, 10);
    assert.equal(totals.cacheRead, 120);
    assert.equal(totals.recorded_total, 450);
  });
});

test("collectVibe collects cumulative snapshot deltas when no action usage exists", async () => {
  await withTempRoot(async (root) => {
    await writeSession(
      root,
      "session-snapshot",
      {
        session_id: "session-snapshot",
        start_time: "2026-12-21T18:00:00.000Z",
        end_time: "2026-12-21T19:00:00.000Z",
        config: { model_name: "mistral-test" },
        token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_input_tokens: 20 },
      },
      [
        {
          type: "projection_delta",
          sequence: 1,
          payload: {
            delta: [
              {
                state: {
                  session: {
                    tokenUsage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 20, totalTokens: 120 },
                    updatedAt: Date.parse("2026-12-21T18:30:00.000Z"),
                  },
                },
              },
            ],
          },
        },
        {
          type: "projection_delta",
          sequence: 2,
          payload: {
            delta: [
              {
                state: {
                  session: {
                    tokenUsage: { inputTokens: 400, outputTokens: 50, cachedInputTokens: 120, totalTokens: 450 },
                    updatedAt: Date.parse("2026-12-21T19:30:00.000Z"),
                  },
                },
              },
            ],
          },
        },
      ],
    );

    const result = await collectVibe(request(), root);
    assert.equal(result.records.length, 2);
    assert.ok(result.records.some((record) => record.createdAt.toISOString() === "2026-12-21T19:30:00.000Z"));
    const totals = result.totalsByWindow.day!;
    assert.equal(totals.input, 280);
    assert.equal(totals.output, 50);
    assert.equal(totals.cacheRead, 120);
    assert.equal(totals.recorded_total, 450);
  });
});

test("collectVibe allocates cumulative snapshot deltas to the requested window", async () => {
  await withTempRoot(async (root) => {
    await writeSession(
      root,
      "session-snapshot-window",
      {
        session_id: "session-snapshot-window",
        start_time: "2026-12-21T18:00:00.000Z",
        end_time: "2026-12-21T19:00:00.000Z",
        config: { model_name: "mistral-test" },
        token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_input_tokens: 20 },
      },
      [
        {
          type: "projection_delta",
          sequence: 1,
          payload: {
            delta: [
              {
                state: {
                  session: {
                    tokenUsage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 20, totalTokens: 120 },
                    updatedAt: Date.parse("2026-12-21T18:30:00.000Z"),
                  },
                },
              },
            ],
          },
        },
        {
          type: "projection_delta",
          sequence: 2,
          payload: {
            delta: [
              {
                state: {
                  session: {
                    tokenUsage: { inputTokens: 400, outputTokens: 50, cachedInputTokens: 120, totalTokens: 450 },
                    updatedAt: Date.parse("2026-12-21T19:30:00.000Z"),
                  },
                },
              },
            ],
          },
        },
      ],
    );

    const hour = createUsageWindows(NOW, "UTC").hour!;
    const result = await collectVibe({ capturedAt: NOW, windows: [hour] }, root);
    assert.equal(result.totalsByWindow.hour?.recorded_total, 330);
    assert.equal(result.totalsByWindow.hour?.input, 200);
    assert.equal(result.totalsByWindow.hour?.output, 30);
    assert.equal(result.totalsByWindow.hour?.cacheRead, 100);
  });
});

test("collectVibe reads generation checkpoints without counting turn usage twice", async () => {
  await withTempRoot(async (root) => {
    const directory = await writeSession(root, "session-generation", {
      session_id: "session-generation",
      start_time: "2026-12-21T18:00:00.000Z",
      end_time: "2026-12-21T19:00:00.000Z",
      config: { model_name: "mistral-test" },
      token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_input_tokens: 20 },
    });
    for (const [generation, input, output, cached, createdAt] of [
      ["0000000000000001", 100, 20, 20, "2026-12-21T18:30:00.000Z"],
      ["0000000000000002", 400, 50, 120, "2026-12-21T19:30:00.000Z"],
    ] as const) {
      const generationDirectory = join(directory, "generations", generation);
      await fs.mkdir(generationDirectory, { recursive: true });
      await fs.writeFile(
        join(generationDirectory, "manifest.json"),
        JSON.stringify({
          snapshot_sequence: Number(generation),
          created_at: createdAt,
        }),
        "utf8",
      );
      await fs.writeFile(
        join(generationDirectory, "checkpoint.json"),
        JSON.stringify({
          committed_token_usage: {
            input_tokens: input,
            output_tokens: output,
            total_tokens: input + output,
            cached_input_tokens: cached,
          },
          turn_token_usage: { input_tokens: 999, output_tokens: 999, total_tokens: 1998 },
        }),
        "utf8",
      );
    }

    const result = await collectVibe(request(), root);
    assert.equal(result.records.length, 2);
    assert.ok(result.records.some((record) => record.createdAt.toISOString() === "2026-12-21T19:30:00.000Z"));
    const totals = result.totalsByWindow.day!;
    assert.equal(totals.input, 280);
    assert.equal(totals.output, 50);
    assert.equal(totals.cacheRead, 120);
    assert.equal(totals.recorded_total, 450);
  });
});

test("collectVibe filters action timestamps and propagates cancellation", async () => {
  await withTempRoot(async (root) => {
    const usage = { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_input_tokens: 20 };
    await writeSession(
      root,
      "session-window",
      {
        session_id: "session-window",
        start_time: "2026-12-21T18:00:00.000Z",
        end_time: "2026-12-21T19:00:00.000Z",
        config: { model_name: "mistral-test" },
        token_usage: usage,
      },
      [
        {
          type: "action_result",
          sequence: 1,
          createdAt: "2026-12-21T18:30:00.000Z",
          payload: { action_id: "action-one", result: { result: { usage } } },
        },
      ],
    );

    const all = await collectVibe(request(), root);
    assert.equal(all.records.length, 1);
    const hour = createUsageWindows(NOW, "UTC").hour!;
    const filtered = await collectVibe({ capturedAt: NOW, windows: [hour] }, root);
    assert.equal(filtered.records.length, 0);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        collectVibe(
          { capturedAt: NOW, windows: Object.values(createUsageWindows(NOW, "UTC")), signal: controller.signal },
          root,
        ),
      (error: unknown) => (error as { code?: string }).code === "cancelled",
    );
  });
});

test("collectVibe reports malformed journal input while retaining metadata usage", async () => {
  await withTempRoot(async (root) => {
    const directory = await writeSession(root, "session-malformed", {
      session_id: "session-malformed",
      start_time: "2026-12-21T18:00:00.000Z",
      end_time: "2026-12-21T19:00:00.000Z",
      config: { model_name: "mistral-test" },
      token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_input_tokens: 20 },
    });
    await fs.appendFile(join(directory, "journal", "0000000000000001.jsonl"), '{"prompt":"do-not-report",}\n', "utf8");

    const result = await collectVibe(request(), root);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]!.recorded_total, 120);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.sessionsSkipped, 1);
    assert.equal(result.coverage.errors.length, 1);
    assert.equal(result.coverage.errors[0]?.message.includes("do-not-report"), false);
  });
});

test("collectVibe reports invalid usage counters without dropping valid metadata", async () => {
  await withTempRoot(async (root) => {
    await writeSession(
      root,
      "session-invalid-usage",
      {
        session_id: "session-invalid-usage",
        start_time: "2026-12-21T18:00:00.000Z",
        end_time: "2026-12-21T19:00:00.000Z",
        config: { model_name: "mistral-test" },
        token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_input_tokens: 20 },
      },
      [
        {
          type: "action_result",
          sequence: 1,
          payload: {
            action_id: "action-invalid",
            result: { result: { usage: { input_tokens: -1, output_tokens: 20, total_tokens: 19 } } },
          },
        },
      ],
    );

    const result = await collectVibe(request(), root);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0]!.recorded_total, 120);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.errors.length, 1);
  });
});

test("collectVibe uses cumulative metadata when no journal usage exists", async () => {
  await withTempRoot(async (root) => {
    await writeSession(root, "session-meta", {
      session_id: "session-meta",
      start_time: "2026-12-21T18:00:00.000Z",
      end_time: "2026-12-21T19:00:00.000Z",
      config: { active_model: "mistral-meta" },
      checkout_root: "/repo/meta",
      token_usage: {
        input_tokens: 500,
        output_tokens: 50,
        total_tokens: 550,
        cached_input_tokens: 100,
      },
    });

    const result = await collectVibe(request(), root);

    assert.equal(result.records.length, 1);
    const record = result.records[0]!;
    assert.equal(record.provider, "vibe");
    assert.equal(record.model, "mistral-meta");
    assert.equal(record.project, "/repo/meta");
    assert.equal(record.createdAt.toISOString(), "2026-12-21T19:00:00.000Z");
    assert.equal(record.input, 400);
    assert.equal(record.output, 50);
    assert.equal(record.cacheRead, 100);
    assert.equal(record.recorded_total, 550);
  });
});
