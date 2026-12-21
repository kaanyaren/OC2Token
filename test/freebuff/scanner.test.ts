import assert from "node:assert/strict";
import { promises as fs, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createUsageWindows } from "../../src/domain/index.js";
import {
  collectFreebuff,
  defaultFreebuffCliRoots,
  defaultFreebuffDesktopProjectsDirectory,
  discoverFreebuffCliChats,
  discoverFreebuffDesktopDatabases,
  runFreebuffDoctor,
} from "../../src/freebuff/index.js";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const TIMESTAMP_MS = 1797862076342; // 2026-12-21T14:07:56.342Z

function windows() {
  return Object.values(createUsageWindows(NOW, "UTC"));
}

function request() {
  return { capturedAt: NOW, windows: windows() };
}

async function withTempRoot(callback: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(join(tmpdir(), "oc2token-freebuff-test-"));
  try {
    await callback(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function runState(agentType: string, cwd: string): unknown {
  return {
    sessionState: {
      fileContext: { cwd, projectRoot: cwd },
      mainAgentState: { agentName: "main-agent", agentType },
    },
  };
}

function cliAssistant(
  id: string,
  usage?: Record<string, unknown>,
  model?: string,
  metadataExtra: Record<string, unknown> = {},
  blocks: readonly unknown[] = [],
): Record<string, unknown> {
  return {
    id,
    variant: "ai",
    content: "",
    blocks,
    timestamp: "05:07 PM",
    metadata: {
      ...(usage === undefined ? {} : { usage }),
      ...(model === undefined ? {} : { model }),
      ...metadataExtra,
    },
  };
}

async function writeCliChat(
  root: string,
  projectDirectory: string,
  chatID: string,
  messages: unknown,
  options: { readonly runState?: unknown; readonly settings?: unknown } = {},
): Promise<string> {
  const chatDirectory = join(root, "projects", projectDirectory, "chats", chatID);
  await fs.mkdir(chatDirectory, { recursive: true });
  const content = typeof messages === "string" ? messages : JSON.stringify(messages);
  await fs.writeFile(join(chatDirectory, "chat-messages.json"), content, "utf8");
  if (options.runState !== undefined) {
    await fs.writeFile(join(chatDirectory, "run-state.json"), JSON.stringify(options.runState), "utf8");
  }
  if (options.settings !== undefined) {
    await fs.writeFile(join(root, "settings.json"), JSON.stringify(options.settings), "utf8");
  }
  return chatDirectory;
}

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type SqliteConstructor = new (path: string, options?: { readonly readOnly?: boolean }) => SqliteDatabase;

function loadSqlite(): SqliteConstructor | null {
  try {
    const require = createRequire(import.meta.url);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("node:sqlite") as { DatabaseSync?: SqliteConstructor };
    return mod.DatabaseSync ?? null;
  } catch {
    return null;
  }
}

const TestDatabaseSync = loadSqlite();

function requireSqlite(): SqliteConstructor {
  if (TestDatabaseSync === null) throw new Error("node:sqlite unavailable");
  return TestDatabaseSync;
}

const NEW_THREADS_DDL = `CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  project_path TEXT,
  title TEXT,
  model TEXT,
  harness_id TEXT,
  sponsored INTEGER,
  byok_connection TEXT,
  agent_mode TEXT,
  created_at INTEGER
)`;

const OLD_THREADS_DDL = `CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  project_path TEXT,
  title TEXT,
  model TEXT,
  agent_mode TEXT,
  created_at INTEGER
)`;

const MESSAGES_DDL = `CREATE TABLE messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT,
  role TEXT,
  metrics_json TEXT,
  ts INTEGER
)`;

const RECEIPTS_DDL = `CREATE TABLE auto_run_decision_receipts (
  id TEXT PRIMARY KEY,
  thread_id TEXT,
  manager_json TEXT,
  outcome_json TEXT,
  created_at INTEGER,
  updated_at INTEGER
)`;

test("defaultFreebuffCliRoots honors env override order and desktop state path", () => {
  const keys = [
    "FREEBUFF_CONFIG_DIR",
    "FREEBUFF_DATA_DIR",
    "CODEBUFF_DATA_DIR",
    "FREEBUFF_DESKTOP_STATE_PATH",
  ] as const;
  const previous = new Map<string, string | undefined>();
  for (const key of keys) previous.set(key, process.env[key]);
  try {
    delete process.env.FREEBUFF_CONFIG_DIR;
    delete process.env.FREEBUFF_DATA_DIR;
    delete process.env.CODEBUFF_DATA_DIR;
    delete process.env.FREEBUFF_DESKTOP_STATE_PATH;
    assert.deepEqual(defaultFreebuffCliRoots(), [
      join(homedir(), ".config", "manicode"),
      join(homedir(), ".config", "manicode-dev"),
      join(homedir(), ".config", "manicode-staging"),
    ]);
    assert.equal(
      defaultFreebuffDesktopProjectsDirectory(),
      join(homedir(), ".config", "freebuff-desktop", "projects"),
    );

    process.env.FREEBUFF_CONFIG_DIR = "~/freebuff-a, ~/freebuff-b";
    process.env.FREEBUFF_DATA_DIR = "/ignored/data";
    process.env.CODEBUFF_DATA_DIR = "/ignored/codebuff";
    assert.deepEqual(defaultFreebuffCliRoots(), [
      join(homedir(), "freebuff-a"),
      join(homedir(), "freebuff-b"),
    ]);

    delete process.env.FREEBUFF_CONFIG_DIR;
    process.env.FREEBUFF_DATA_DIR = "/env/data";
    assert.deepEqual(defaultFreebuffCliRoots(), ["/env/data"]);
    delete process.env.FREEBUFF_DATA_DIR;
    process.env.CODEBUFF_DATA_DIR = "/env/codebuff";
    assert.deepEqual(defaultFreebuffCliRoots(), ["/env/codebuff"]);

    process.env.FREEBUFF_DESKTOP_STATE_PATH = "~/desktop/state.json";
    assert.equal(defaultFreebuffDesktopProjectsDirectory(), join(homedir(), "desktop", "projects"));
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("collectFreebuff CLI reads marked Freebuff usage and skips unmarked paid chats", async () => {
  await withTempRoot(async (root) => {
    const messageID = "ai-1797862076342-abc";
    await writeCliChat(
      root,
      "proj-one",
      "2026-12-21T13-30-00.000Z",
      [
        { id: "user-1", variant: "user", content: "hello", timestamp: "05:00 PM" },
        { id: "ai-old", variant: "ai", content: "legacy without usage", blocks: [] },
        cliAssistant(
          messageID,
          {
            inputTokens: 1000,
            cacheReadInputTokens: 900,
            outputTokens: 50,
            reasoningOutputTokens: 10,
            totalTokens: 960,
          },
          "deepseek/deepseek-v4-flash",
        ),
      ],
      { runState: runState("base3-free-catalog", "/repo/freebuff") },
    );
    await writeCliChat(
      root,
      "proj-one",
      "2026-12-21T08-00-00.000Z",
      [cliAssistant("ai-old-2")],
      { runState: runState("base2-free-mimo", "/repo/old") },
    );
    // Shared manicode root, unmarked paid Codebuff chat: must be skipped entirely.
    await writeCliChat(root, "proj-two", "2026-12-21T09-00-00.000Z", [
      cliAssistant("ai-1797860000000-paid", { inputTokens: 500, outputTokens: 100 }, "paid/model"),
    ]);

    const result = await collectFreebuff(request(), {
      cliRoots: [root],
      desktopProjectsDirectory: join(root, "none"),
    });

    assert.equal(result.source, "freebuff");
    assert.equal(result.records.length, 2);
    const record = result.records.find((candidate) => candidate.messageID === messageID)!;
    assert.equal(record.provider, "freebuff");
    assert.equal(record.model, "deepseek/deepseek-v4-flash");
    assert.equal(record.input, 100);
    assert.equal(record.cacheRead, 900);
    assert.equal(record.output, 40);
    assert.equal(record.reasoning, 10);
    assert.equal(record.cacheWrite, 0);
    assert.equal(record.createdAt.getTime(), TIMESTAMP_MS);
    assert.equal(record.messageID, messageID);
    assert.equal(record.project, "/repo/freebuff");
    assert.ok(!record.sessionID.includes("/"));
    assert.ok(record.sessionID.includes("proj-one"));
    assert.ok(record.sessionID.includes("2026-12-21T13-30-00.000Z"));

    const legacy = result.records.find((candidate) => candidate.messageID === "ai-old")!;
    assert.equal(legacy.input, 2);
    assert.equal(legacy.output, 0);
    assert.equal(legacy.reasoning, 0);
    assert.equal(legacy.cacheRead, 0);
    assert.equal(legacy.cacheWrite, 0);
    assert.equal(legacy.model, "unknown");
    assert.equal(legacy.project, "/repo/freebuff");
    assert.equal(legacy.createdAt.getTime(), Date.parse("2026-12-21T13:30:00.000Z"));

    assert.equal(result.coverage.complete, true);
    assert.equal(result.coverage.sessionsDiscovered, 3);
    assert.equal(result.coverage.sessionsScanned, 3);
    assert.equal(result.coverage.sessionsSkipped, 0);
    assert.equal(result.coverage.pagesRead, 3);
    assert.equal(result.totalsByWindow.day?.recorded_total, 1052);
  });
});

test("collectFreebuff CLI clamps cache reads, tolerates omitted reasoning, and isolates malformed JSON", async () => {
  await withTempRoot(async (root) => {
    await writeCliChat(
      root,
      "proj-clamp",
      "2026-12-21T09-00-00.000Z",
      [cliAssistant("assistant-no-id", { inputTokens: 100, cacheReadInputTokens: 150, outputTokens: 20 })],
      {
        runState: {
          sessionState: {
            fileContext: { projectRoot: "/repo/fallback" },
            mainAgentState: { agentType: "base3-free-clamp" },
          },
        },
        settings: { freebuffModel: "fallback/model" },
      },
    );
    await writeCliChat(root, "proj-meta", "2026-12-21T09-30-00.000Z", [
      cliAssistant("assistant-zero", { inputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0 }),
      cliAssistant(
        "assistant-meta",
        { inputTokens: 10, cacheReadInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
        undefined,
        { runState: { sessionState: { mainAgentState: { agentType: "base3-free-catalog" } } } },
      ),
    ]);
    await writeCliChat(root, "proj-bad", "2026-12-21T09-40-00.000Z", "{not-json");

    const result = await collectFreebuff(request(), {
      cliRoots: [root],
      desktopProjectsDirectory: join(root, "none"),
    });

    assert.equal(result.records.length, 2);

    const clamped = result.records.find((record) => record.sessionID.includes("proj-clamp"))!;
    assert.equal(clamped.input, 0);
    assert.equal(clamped.cacheRead, 100);
    assert.equal(clamped.output, 20);
    assert.equal(clamped.reasoning, 0);
    assert.equal(clamped.cacheWrite, 0);
    assert.equal(clamped.model, "fallback/model");
    assert.equal(clamped.project, "/repo/fallback");
    assert.equal(clamped.createdAt.getTime(), Date.parse("2026-12-21T09:00:00.000Z"));

    const messageMarked = result.records.find((record) => record.sessionID.includes("proj-meta"))!;
    assert.equal(messageMarked.model, "fallback/model");
    assert.equal(messageMarked.input, 10);
    assert.equal(messageMarked.output, 5);
    assert.equal(messageMarked.reasoning, 0);
    assert.equal(messageMarked.createdAt.getTime(), Date.parse("2026-12-21T09:30:00.000Z"));

    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.sessionsDiscovered, 3);
    assert.equal(result.coverage.sessionsScanned, 2);
    assert.equal(result.coverage.sessionsSkipped, 1);
    assert.equal(result.coverage.pagesRead, 3);
    assert.equal(result.coverage.errors.length, 1);
    assert.ok(result.coverage.errors[0]!.sessionID?.includes("proj-bad"));
  });
});

test("collectFreebuff CLI estimates older chats without metadata.usage from message and tool text", async () => {
  await withTempRoot(async (root) => {
    await writeCliChat(
      root,
      "proj-est",
      "2026-12-21T13-30-00.000Z",
      [
        { id: "user-1", variant: "user", content: "u".repeat(40), timestamp: "05:00 PM" },
        {
          id: "ai-1797862076342-est1",
          variant: "ai",
          content: "",
          blocks: [
            { type: "text", textType: "reasoning", content: "r".repeat(40) },
            { type: "text", textType: "text", content: "t".repeat(80) },
            { type: "tool", toolName: "search", input: "i".repeat(20), output: "o".repeat(200) },
          ],
        },
        { id: "user-2", variant: "user", content: "u".repeat(8), timestamp: "05:01 PM" },
        {
          id: "ai-1797862076343-est2",
          variant: "ai",
          content: "",
          blocks: [{ type: "text", textType: "text", content: "done" }],
        },
      ],
      {
        runState: runState("base3-free-catalog", "/repo/estimated"),
        settings: { freebuffModel: "fallback/estimated" },
      },
    );

    const result = await collectFreebuff(request(), {
      cliRoots: [root],
      desktopProjectsDirectory: join(root, "none"),
    });

    assert.equal(result.records.length, 2);
    const first = result.records.find((record) => record.messageID === "ai-1797862076342-est1")!;
    assert.equal(first.provider, "freebuff");
    assert.equal(first.input, 60);
    assert.equal(first.output, 25);
    assert.equal(first.reasoning, 10);
    assert.equal(first.cacheRead, 0);
    assert.equal(first.cacheWrite, 0);
    assert.equal(first.model, "fallback/estimated");
    assert.equal(first.project, "/repo/estimated");
    assert.equal(first.createdAt.getTime(), TIMESTAMP_MS);

    const second = result.records.find((record) => record.messageID === "ai-1797862076343-est2")!;
    assert.equal(second.input, 2);
    assert.equal(second.output, 1);
    assert.equal(second.reasoning, 0);
    assert.equal(result.coverage.complete, true);
    assert.equal(result.coverage.sessionsScanned, 1);
    assert.equal(result.coverage.errors.length, 0);
  });
});

test("collectFreebuff CLI keeps exact metadata.usage instead of block estimates", async () => {
  await withTempRoot(async (root) => {
    await writeCliChat(
      root,
      "proj-exact",
      "2026-12-21T09-00-00.000Z",
      [
        { id: "user-1", variant: "user", content: "u".repeat(400), timestamp: "05:00 PM" },
        {
          id: "ai-1797862076342-exact",
          variant: "ai",
          content: "",
          blocks: [
            { type: "text", textType: "reasoning", content: "r".repeat(400) },
            { type: "text", textType: "text", content: "t".repeat(400) },
            { type: "tool", toolName: "x", input: "i".repeat(400), output: "o".repeat(400) },
          ],
          timestamp: "05:07 PM",
          metadata: {
            usage: {
              inputTokens: 100,
              cacheReadInputTokens: 20,
              outputTokens: 10,
              reasoningOutputTokens: 2,
            },
            model: "exact/model",
          },
        },
      ],
      { runState: runState("base3-free-catalog", "/repo/exact") },
    );

    const result = await collectFreebuff(request(), {
      cliRoots: [root],
      desktopProjectsDirectory: join(root, "none"),
    });

    assert.equal(result.records.length, 1);
    const record = result.records[0]!;
    assert.equal(record.input, 80);
    assert.equal(record.cacheRead, 20);
    assert.equal(record.output, 8);
    assert.equal(record.reasoning, 2);
    assert.equal(record.cacheWrite, 0);
    assert.equal(record.model, "exact/model");
  });
});

test("collectFreebuff CLI skips unmarked chats even when assistant blocks contain text", async () => {
  await withTempRoot(async (root) => {
    await writeCliChat(root, "proj-paid", "2026-12-21T09-00-00.000Z", [
      { id: "user-1", variant: "user", content: "u".repeat(40) },
      {
        id: "ai-1797862076342-paid",
        variant: "ai",
        content: "",
        blocks: [
          { type: "text", textType: "reasoning", content: "r".repeat(40) },
          { type: "text", textType: "text", content: "t".repeat(80) },
        ],
      },
    ]);

    const result = await collectFreebuff(request(), {
      cliRoots: [root],
      desktopProjectsDirectory: join(root, "none"),
    });

    assert.equal(result.records.length, 0);
    assert.equal(result.coverage.sessionsScanned, 1);
    assert.equal(result.coverage.complete, true);
    assert.equal(result.coverage.errors.length, 0);
  });
});

test("collectFreebuff CLI does not estimate divider or mode-divider assistant messages", async () => {
  await withTempRoot(async (root) => {
    await writeCliChat(
      root,
      "proj-divider",
      "2026-12-21T09-00-00.000Z",
      [
        { id: "user-1", variant: "user", content: "u".repeat(40) },
        {
          id: "divider-1797862076342",
          variant: "ai",
          content: "",
          blocks: [{ type: "mode-divider", mode: "LITE" }],
        },
        {
          id: "ai-1797862076342-divider",
          variant: "ai",
          content: "",
          blocks: [{ type: "divider" }],
        },
      ],
      { runState: runState("base3-free-catalog", "/repo/divider") },
    );

    const result = await collectFreebuff(request(), {
      cliRoots: [root],
      desktopProjectsDirectory: join(root, "none"),
    });

    assert.equal(result.records.length, 0);
    assert.equal(result.coverage.sessionsScanned, 1);
    assert.equal(result.coverage.complete, true);
    assert.equal(result.coverage.errors.length, 0);
  });
});

test(
  "collectFreebuff Desktop reads WAL rows, splits tokens, filters harnesses, and counts manager receipts once",
  { skip: TestDatabaseSync === null },
  async () => {
    await withTempRoot(async (root) => {
      const DatabaseSync = requireSqlite();
      const projectsDirectory = join(root, "projects");
      const dbDirectory = join(projectsDirectory, "p1");
      await fs.mkdir(dbDirectory, { recursive: true });
      const db = new DatabaseSync(join(dbDirectory, "desktop-v2.db"));
      try {
        db.exec("PRAGMA journal_mode = WAL;");
        db.exec("PRAGMA wal_autocheckpoint = 0;");
        db.exec(NEW_THREADS_DDL);
        db.exec(MESSAGES_DDL);
        db.exec(RECEIPTS_DDL);

        const insertThread = db.prepare(
          "INSERT INTO threads (id, project_id, project_path, title, model, harness_id, sponsored, byok_connection, agent_mode, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        );
        insertThread.run("t-core", "p1", "/repo/one", "One", "m-abc", "codebuff", 0, null, "default", 1);
        insertThread.run(
          "t-claude",
          "p1",
          "/repo/claude",
          "Claude",
          "claude-sonnet",
          "claude-code",
          0,
          null,
          "default",
          1,
        );
        insertThread.run("t-codex", "p1", "/repo/codex", "Codex", "gpt-5-codex", "codex", 0, null, "default", 1);
        insertThread.run(
          "t-sponsor",
          "p1",
          "/repo/sponsor",
          "Sponsor",
          "sponsor/model",
          "claude-code",
          1,
          null,
          "default",
          1,
        );
        insertThread.run(
          "t-byok",
          "p1",
          "/repo/byok",
          "Byok",
          "byok/model",
          "codex",
          0,
          "conn-1",
          "default",
          1,
        );
        insertThread.run("t-default", "p1", "/repo/default", "Default", "default/model", null, 0, null, "default", 1);

        const messageTimestamp = Date.parse("2026-12-21T10:00:00.000Z");
        const insertMessage = db.prepare(
          "INSERT INTO messages (seq, thread_id, role, metrics_json, ts) VALUES (?,?,?,?,?)",
        );
        insertMessage.run(
          1,
          "t-core",
          "assistant",
          JSON.stringify({
            usage: {
              inputTokens: 1000,
              cachedInputTokens: 900,
              outputTokens: 50,
              reasoningOutputTokens: 10,
              totalTokens: 960,
            },
          }),
          messageTimestamp,
        );
        insertMessage.run(
          2,
          "t-core",
          "user",
          JSON.stringify({ usage: { inputTokens: 9999, outputTokens: 9999 } }),
          messageTimestamp,
        );
        insertMessage.run(3, "t-core", "assistant", "not-json", messageTimestamp);
        insertMessage.run(
          4,
          "t-core",
          "assistant",
          JSON.stringify({ usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 } }),
          messageTimestamp,
        );
        insertMessage.run(5, "t-core", "assistant", JSON.stringify({ usage: { inputTokens: 100 } }), messageTimestamp);
        insertMessage.run(
          6,
          "t-claude",
          "assistant",
          JSON.stringify({ usage: { inputTokens: 500, outputTokens: 50 } }),
          messageTimestamp,
        );
        insertMessage.run(
          7,
          "t-codex",
          "assistant",
          JSON.stringify({ usage: { inputTokens: 600, outputTokens: 60 } }),
          messageTimestamp,
        );
        insertMessage.run(
          8,
          "t-sponsor",
          "assistant",
          JSON.stringify({ usage: { inputTokens: 200, outputTokens: 20 } }),
          messageTimestamp,
        );
        insertMessage.run(
          9,
          "t-byok",
          "assistant",
          JSON.stringify({ usage: { inputTokens: 300, outputTokens: 30 } }),
          messageTimestamp,
        );
        insertMessage.run(
          10,
          "t-default",
          "assistant",
          JSON.stringify({ usage: { inputTokens: 400, outputTokens: 40 } }),
          messageTimestamp,
        );

        const insertReceipt = db.prepare(
          "INSERT INTO auto_run_decision_receipts (id, thread_id, manager_json, outcome_json, created_at, updated_at) VALUES (?,?,?,?,?,?)",
        );
        const finishedAt = Date.parse("2026-12-21T10:05:00.000Z");
        insertReceipt.run(
          "r1",
          "t-core",
          JSON.stringify({
            model: "manager/model",
            harnessId: "codebuff",
            finishedAt,
            usage: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 30, reasoningOutputTokens: 5 },
          }),
          JSON.stringify({ usage: { inputTokens: 99999, outputTokens: 99999 } }),
          1,
          1,
        );
        const updatedAt = Date.parse("2026-12-21T09:45:00.000Z");
        insertReceipt.run(
          "r2",
          "t-sponsor",
          JSON.stringify({ usage: { inputTokens: 10, outputTokens: 5 } }),
          JSON.stringify({ usage: { inputTokens: 88888, outputTokens: 88888 } }),
          1,
          updatedAt,
        );
        insertReceipt.run(
          "r3",
          "t-core",
          JSON.stringify({ harnessId: "codex", finishedAt, usage: { inputTokens: 77, outputTokens: 7 } }),
          null,
          1,
          1,
        );
        insertReceipt.run(
          "r4",
          "t-core",
          JSON.stringify({ harnessId: "default", finishedAt, usage: {} }),
          JSON.stringify({ usage: { inputTokens: 1234, outputTokens: 1234 } }),
          1,
          1,
        );
        const createdFallback = Date.parse("2026-12-21T08:00:00.000Z");
        insertReceipt.run(
          "r5",
          "t-default",
          JSON.stringify({ harnessId: "", finishedAt: 0, usage: { inputTokens: 8, outputTokens: 2 } }),
          null,
          createdFallback,
          0,
        );

        const sourceFilesBefore = (await fs.readdir(dbDirectory)).sort();
        assert.ok(sourceFilesBefore.includes("desktop-v2.db-wal"));

        const temporaryBefore = new Set(
          readdirSync(tmpdir()).filter((name) => name.startsWith("oc2token-freebuff-")),
        );
        const result = await collectFreebuff(request(), {
          cliRoots: [],
          desktopProjectsDirectory: projectsDirectory,
        });

        const sourceFilesAfter = (await fs.readdir(dbDirectory)).sort();
        assert.deepEqual(sourceFilesAfter, sourceFilesBefore);
        const leakedTemporary = readdirSync(tmpdir()).filter(
          (name) => name.startsWith("oc2token-freebuff-") && !temporaryBefore.has(name),
        );
        assert.deepEqual(leakedTemporary, []);

        assert.equal(result.source, "freebuff");
        assert.equal(result.records.length, 7);
        for (const record of result.records) assert.equal(record.provider, "freebuff");

        const coreMessage = result.records.find(
          (record) => record.sessionID === "p1-t-core" && record.messageID === "msg-1",
        )!;
        assert.equal(coreMessage.input, 100);
        assert.equal(coreMessage.cacheRead, 900);
        assert.equal(coreMessage.output, 40);
        assert.equal(coreMessage.reasoning, 10);
        assert.equal(coreMessage.cacheWrite, 0);
        assert.equal(coreMessage.model, "m-abc");
        assert.equal(coreMessage.project, "/repo/one");
        assert.equal(coreMessage.createdAt.getTime(), messageTimestamp);

        const coreReceipt = result.records.find((record) => record.messageID === "receipt-r1")!;
        assert.equal(coreReceipt.model, "manager/model");
        assert.equal(coreReceipt.createdAt.getTime(), finishedAt);
        assert.equal(coreReceipt.input, 400);
        assert.equal(coreReceipt.cacheRead, 100);
        assert.equal(coreReceipt.output, 25);
        assert.equal(coreReceipt.reasoning, 5);
        assert.equal(coreReceipt.cacheWrite, 0);
        assert.equal(coreReceipt.tokenRevision, "desktop:t-core:receipt:r1");

        const sponsorReceipt = result.records.find((record) => record.messageID === "receipt-r2")!;
        assert.equal(sponsorReceipt.model, "sponsor/model");
        assert.equal(sponsorReceipt.createdAt.getTime(), updatedAt);
        assert.equal(sponsorReceipt.input, 10);
        assert.equal(sponsorReceipt.output, 5);

        const createdReceipt = result.records.find((record) => record.messageID === "receipt-r5")!;
        assert.equal(createdReceipt.model, "default/model");
        assert.equal(createdReceipt.createdAt.getTime(), createdFallback);

        assert.ok(!result.records.some((record) => record.messageID === "receipt-r3"));
        assert.ok(!result.records.some((record) => record.messageID === "receipt-r4"));
        assert.ok(!result.records.some((record) => record.sessionID === "p1-t-claude"));
        assert.ok(!result.records.some((record) => record.sessionID === "p1-t-codex"));
        assert.ok(result.records.some((record) => record.sessionID === "p1-t-sponsor" && record.messageID === "msg-8"));
        assert.ok(result.records.some((record) => record.sessionID === "p1-t-byok" && record.messageID === "msg-9"));
        assert.ok(
          result.records.some((record) => record.sessionID === "p1-t-default" && record.messageID === "msg-10"),
        );

        assert.equal(result.coverage.complete, true);
        assert.equal(result.coverage.sessionsDiscovered, 1);
        assert.equal(result.coverage.sessionsScanned, 1);
        assert.equal(result.coverage.sessionsSkipped, 0);
        assert.equal(result.coverage.pagesRead, 1);
        assert.equal(result.totalsByWindow.day?.recorded_total, 2595);
      } finally {
        db.close();
      }
    });
  },
);

test(
  "collectFreebuff Desktop handles older schema without receipt table and isolates corrupt databases",
  { skip: TestDatabaseSync === null },
  async () => {
    await withTempRoot(async (root) => {
      const DatabaseSync = requireSqlite();
      const projectsDirectory = join(root, "projects");
      const oldDirectory = join(projectsDirectory, "p1");
      await fs.mkdir(oldDirectory, { recursive: true });
      const oldDb = new DatabaseSync(join(oldDirectory, "desktop-v2.db"));
      try {
        oldDb.exec("PRAGMA journal_mode = WAL;");
        oldDb.exec(OLD_THREADS_DDL);
        oldDb.exec(MESSAGES_DDL);
        oldDb
          .prepare(
            "INSERT INTO threads (id, project_id, project_path, title, model, agent_mode, created_at) VALUES (?,?,?,?,?,?,?)",
          )
          .run("old-1", "p1", "/repo/old", "Old", "m-abc", "default", 1);
        const timestamp = Date.parse("2026-12-21T10:10:00.000Z");
        oldDb
          .prepare("INSERT INTO messages (seq, thread_id, role, metrics_json, ts) VALUES (?,?,?,?,?)")
          .run(
            1,
            "old-1",
            "assistant",
            JSON.stringify({
              usage: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 12, reasoningOutputTokens: 2 },
            }),
            timestamp,
          );

        const corruptDirectory = join(projectsDirectory, "bad");
        await fs.mkdir(corruptDirectory, { recursive: true });
        await fs.writeFile(
          join(corruptDirectory, "desktop-v2.db"),
          "this is not a sqlite database",
          "utf8",
        );

        const result = await collectFreebuff(request(), {
          cliRoots: [],
          desktopProjectsDirectory: projectsDirectory,
        });

        assert.equal(result.records.length, 1);
        const record = result.records[0]!;
        assert.equal(record.sessionID, "p1-old-1");
        assert.equal(record.model, "m-abc");
        assert.equal(record.input, 100);
        assert.equal(record.cacheRead, 20);
        assert.equal(record.output, 10);
        assert.equal(record.reasoning, 2);
        assert.equal(record.cacheWrite, 0);
        assert.equal(record.project, "/repo/old");
        assert.equal(record.createdAt.getTime(), timestamp);

        assert.equal(result.coverage.complete, false);
        assert.equal(result.coverage.sessionsDiscovered, 2);
        assert.equal(result.coverage.sessionsScanned, 1);
        assert.equal(result.coverage.sessionsSkipped, 1);
        assert.equal(result.coverage.pagesRead, 1);
        assert.equal(result.coverage.errors.length, 1);
        assert.equal(result.coverage.errors[0]!.sessionID, "bad");
      } finally {
        oldDb.close();
      }
    });
  },
);

test(
  "collectFreebuff Desktop skips default-harness threads when state.json selects codex",
  { skip: TestDatabaseSync === null },
  async () => {
    await withTempRoot(async (root) => {
      const DatabaseSync = requireSqlite();
      const projectsDirectory = join(root, "projects");
      const dbDirectory = join(projectsDirectory, "p1");
      await fs.mkdir(dbDirectory, { recursive: true });
      await fs.writeFile(join(root, "state.json"), JSON.stringify({ agentHarness: "codex" }), "utf8");
      const db = new DatabaseSync(join(dbDirectory, "desktop-v2.db"));
      try {
        db.exec("PRAGMA journal_mode = WAL;");
        db.exec(NEW_THREADS_DDL);
        db.exec(MESSAGES_DDL);
        const insertThread = db.prepare(
          "INSERT INTO threads (id, project_id, project_path, title, model, harness_id, sponsored, byok_connection, agent_mode, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        );
        insertThread.run("t-default", "p1", "/repo/default", "Default", "codex-model", null, 0, null, "default", 1);
        insertThread.run("t-explicit", "p1", "/repo/explicit", "Explicit", "m-explicit", "codebuff", 0, null, "default", 1);
        const timestamp = Date.parse("2026-12-21T10:20:00.000Z");
        const insertMessage = db.prepare(
          "INSERT INTO messages (seq, thread_id, role, metrics_json, ts) VALUES (?,?,?,?,?)",
        );
        insertMessage.run(
          1,
          "t-default",
          "assistant",
          JSON.stringify({ usage: { inputTokens: 50, outputTokens: 5 } }),
          timestamp,
        );
        insertMessage.run(
          2,
          "t-explicit",
          "assistant",
          JSON.stringify({ usage: { inputTokens: 60, outputTokens: 6 } }),
          timestamp,
        );

        const result = await collectFreebuff(request(), {
          cliRoots: [],
          desktopProjectsDirectory: projectsDirectory,
        });

        assert.equal(result.records.length, 1);
        const record = result.records[0]!;
        assert.equal(record.sessionID, "p1-t-explicit");
        assert.equal(record.model, "m-explicit");
        assert.equal(result.coverage.complete, true);
        assert.equal(result.coverage.sessionsScanned, 1);
      } finally {
        db.close();
      }
    });
  },
);

test("runFreebuffDoctor reports missing when no chats or databases exist", async () => {
  await withTempRoot(async (root) => {
    const cliRoot = join(root, "cli");
    const projectsDirectory = join(root, "projects");
    await fs.mkdir(cliRoot, { recursive: true });
    await fs.mkdir(projectsDirectory, { recursive: true });
    const check = await runFreebuffDoctor({
      cliRoots: [cliRoot],
      desktopProjectsDirectory: projectsDirectory,
    });
    assert.deepEqual(check, {
      name: "freebuff",
      ok: false,
      missing: true,
      message: "No Freebuff CLI chats or Desktop databases found",
    });
  });
});

test("runFreebuffDoctor reports found chats and usage", async () => {
  await withTempRoot(async (root) => {
    await writeCliChat(
      root,
      "proj",
      "2026-12-21T10-00-00.000Z",
      [cliAssistant("ai-1797862076342-x", { inputTokens: 10, outputTokens: 5 }, "model/x")],
      { runState: runState("base3-free-catalog", "/repo/doctor") },
    );
    const check = await runFreebuffDoctor({
      cliRoots: [root],
      desktopProjectsDirectory: join(root, "none"),
    });
    assert.equal(check.name, "freebuff");
    assert.equal(check.ok, true);
    assert.equal(check.missing, undefined);
    assert.match(check.message, /Found 1 Freebuff CLI chat\(s\) and 0 Desktop database\(s\)/);
    assert.match(check.message, /usage found/);
  });
});

test("discovery helpers skip symlinks and return deterministic sorted paths", async () => {
  await withTempRoot(async (root) => {
    const chatDirectory = await writeCliChat(root, "proj", "2026-12-21T10-00-00.000Z", []);
    const cliFiles = discoverFreebuffCliChats(root);
    assert.equal(cliFiles.length, 1);
    assert.ok(cliFiles[0]!.endsWith(join("proj", "chats", "2026-12-21T10-00-00.000Z", "chat-messages.json")));

    const projectsDirectory = join(root, "desktop-projects");
    const realDbDirectory = join(projectsDirectory, "real");
    await fs.mkdir(realDbDirectory, { recursive: true });
    await fs.writeFile(join(realDbDirectory, "desktop-v2.db"), "", "utf8");
    const symlinkProject = join(projectsDirectory, "link-project");
    await fs.symlink(realDbDirectory, symlinkProject);
    const files = discoverFreebuffDesktopDatabases(projectsDirectory);
    assert.equal(files.length, 1);
    assert.equal(files[0], join(realDbDirectory, "desktop-v2.db"));

    // Symlinked chat-messages.json is skipped by discovery.
    await fs.rm(join(chatDirectory, "chat-messages.json"));
    await fs.symlink(join(realDbDirectory, "desktop-v2.db"), join(chatDirectory, "chat-messages.json"));
    assert.equal(discoverFreebuffCliChats(root).length, 0);
  });
});
