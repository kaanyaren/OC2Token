import { promises as nodeFs, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  containsInstant,
  createUsageRecord,
  DomainError,
  cancellationError,
  isCancellationError,
  toCollectionError,
  type CollectionError,
  type CollectionRequest,
  type CollectionResult,
  type TokenComponents,
  type UsageRecord,
} from "../domain/index.js";
import { UsageRecordReducer } from "../accounting/reducer.js";
import { buildRecordResult } from "../usage/record-result.js";
import {
  defaultFreebuffCliRoots,
  defaultFreebuffDesktopProjectsDirectory,
  discoverFreebuffCliChatEntries,
  discoverFreebuffDesktopDatabases,
} from "./discovery.js";

export interface FreebuffCollectionOptions {
  readonly cliRoots?: ReadonlyArray<string>;
  readonly desktopProjectsDirectory?: string;
}

/** Guards against one giant chat file exhausting memory. */
const MAX_CHAT_BYTES = 256 * 1024 * 1024;
const FREE_AGENT_TYPE = /^base\d+-free/;

// SQLite driver lazy loading — mirrors the Antigravity scanner's pattern.
let cachedDatabaseSync: typeof import("node:sqlite").DatabaseSync | null | undefined = undefined;
let sqliteLoadAttempted = false;
let sqliteLoadError: string | null = null;

function getDatabaseSync(): typeof import("node:sqlite").DatabaseSync | null {
  if (cachedDatabaseSync !== undefined) {
    return cachedDatabaseSync;
  }
  if (sqliteLoadAttempted) {
    return cachedDatabaseSync ?? null;
  }
  sqliteLoadAttempted = true;
  try {
    const require = createRequire(import.meta.url);
    const mod = require("node:sqlite") as { DatabaseSync?: typeof import("node:sqlite").DatabaseSync };
    cachedDatabaseSync = mod.DatabaseSync ?? null;
    sqliteLoadError = null;
  } catch (error) {
    cachedDatabaseSync = null;
    sqliteLoadError = error instanceof Error ? error.message : String(error);
  }
  return cachedDatabaseSync;
}

export function isFreebuffSqliteAvailable(): boolean {
  return getDatabaseSync() !== null;
}

function getSqliteLoadError(): string {
  return sqliteLoadError ?? "node:sqlite unavailable";
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason = signal.reason;
    throw cancellationError(reason instanceof Error ? reason.message : undefined);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeRecordID(value: string, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f/]/g, "_").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

function cleanProject(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 1024) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(trimmed)) return undefined;
  return trimmed;
}

function requiredToken(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function optionalToken(value: unknown): number | null {
  if (value === undefined || value === null) return 0;
  return requiredToken(value);
}

function allZero(tokens: TokenComponents): boolean {
  return (
    tokens.input === 0 &&
    tokens.output === 0 &&
    tokens.reasoning === 0 &&
    tokens.cacheRead === 0 &&
    tokens.cacheWrite === 0
  );
}

/**
 * Freebuff CLI reports cache-inclusive input and reasoning-inclusive output
 * as subsets, while this project sums the five buckets separately.
 */
function cliTokens(usage: Record<string, unknown>): TokenComponents | null {
  const inputTotal = requiredToken(usage.inputTokens);
  const outputTotal = requiredToken(usage.outputTokens);
  if (inputTotal === null || outputTotal === null) return null;
  const cached = optionalToken(usage.cacheReadInputTokens);
  const reasoningTotal = optionalToken(usage.reasoningOutputTokens);
  if (cached === null || reasoningTotal === null) return null;
  const cacheRead = Math.min(cached, inputTotal);
  const reasoning = Math.min(reasoningTotal, outputTotal);
  return {
    input: inputTotal - cacheRead,
    output: outputTotal - reasoning,
    reasoning,
    cacheRead,
    cacheWrite: 0,
  };
}

const ESTIMATE_CHARS_PER_TOKEN = 4;

function addCharCount(total: number, chars: number): number {
  if (!Number.isSafeInteger(chars) || chars <= 0) return total;
  return total >= Number.MAX_SAFE_INTEGER - chars ? Number.MAX_SAFE_INTEGER : total + chars;
}

function valueChars(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (value === undefined || value === null) return 0;
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" && Number.isSafeInteger(serialized.length) ? serialized.length : 0;
  } catch {
    return 0;
  }
}

function isUser(message: Record<string, unknown>): boolean {
  return message.variant === "user" || message.role === "user";
}

function isToolBlock(block: Record<string, unknown>): boolean {
  return (
    (typeof block.type === "string" && block.type.toLowerCase() === "tool") ||
    block.toolName !== undefined ||
    block.input !== undefined ||
    block.output !== undefined
  );
}

function isReasoningBlock(block: Record<string, unknown>): boolean {
  for (const value of [block.type, block.textType, block.contentType]) {
    if (typeof value === "string" && /(?:reason|think)/i.test(value)) return true;
  }
  return false;
}

function isDividerAssistant(message: Record<string, unknown>): boolean {
  if (Array.isArray(message.blocks) && message.blocks.length > 0) {
    for (const rawBlock of message.blocks) {
      if (!isRecord(rawBlock)) return false;
      const type = typeof rawBlock.type === "string" ? rawBlock.type.toLowerCase() : "";
      if (type !== "divider" && type !== "mode-divider") return false;
    }
    return true;
  }
  return typeof message.id === "string" && /^divider[-_:]/i.test(message.id.trim());
}

function userContentChars(message: Record<string, unknown>): number {
  if (typeof message.content === "string") return message.content.length;
  if (Array.isArray(message.content)) return valueChars(message.content);
  return 0;
}

function estimateCliMessageChars(
  message: Record<string, unknown>,
  pendingUserChars: number,
): { readonly input: number; readonly output: number; readonly reasoning: number } {
  let toolInputChars = 0;
  let toolOutputChars = 0;
  let textChars = 0;
  let reasoningChars = 0;
  if (Array.isArray(message.blocks)) {
    for (const rawBlock of message.blocks) {
      if (!isRecord(rawBlock)) continue;
      if (isToolBlock(rawBlock)) {
        toolInputChars = addCharCount(toolInputChars, valueChars(rawBlock.input));
        toolOutputChars = addCharCount(toolOutputChars, valueChars(rawBlock.output));
        continue;
      }
      if (typeof rawBlock.content === "string") {
        if (isReasoningBlock(rawBlock)) {
          reasoningChars = addCharCount(reasoningChars, rawBlock.content.length);
        } else {
          textChars = addCharCount(textChars, rawBlock.content.length);
        }
      }
    }
  }
  return {
    input: addCharCount(pendingUserChars, toolOutputChars),
    output: addCharCount(textChars, toolInputChars),
    reasoning: reasoningChars,
  };
}

function estimateCliTokens(message: Record<string, unknown>, pendingUserChars: number): TokenComponents {
  const chars = estimateCliMessageChars(message, pendingUserChars);
  const charsToTokens = (value: number): number =>
    value > 0 ? Math.ceil(value / ESTIMATE_CHARS_PER_TOKEN) : 0;
  return {
    input: charsToTokens(chars.input),
    output: charsToTokens(chars.output),
    reasoning: charsToTokens(chars.reasoning),
    cacheRead: 0,
    cacheWrite: 0,
  };
}

function desktopTokens(usage: Record<string, unknown>): TokenComponents | null {
  const inputTotal = requiredToken(usage.inputTokens);
  const outputTotal = requiredToken(usage.outputTokens);
  if (inputTotal === null || outputTotal === null) return null;
  const cachedRaw = usage.cachedInputTokens !== undefined ? usage.cachedInputTokens : usage.cacheReadInputTokens;
  const cached = optionalToken(cachedRaw);
  const reasoningTotal = optionalToken(usage.reasoningOutputTokens);
  if (cached === null || reasoningTotal === null) return null;
  const cacheRead = Math.min(cached, inputTotal);
  const reasoning = Math.min(reasoningTotal, outputTotal);
  return {
    input: inputTotal - cacheRead,
    output: outputTotal - reasoning,
    reasoning,
    cacheRead,
    cacheWrite: 0,
  };
}

function dateFromEpochMs(value: unknown): Date | undefined {
  let milliseconds: number | undefined;
  if (typeof value === "number") milliseconds = value;
  else if (typeof value === "bigint") milliseconds = Number(value);
  else if (typeof value === "string" && /^\d+$/.test(value.trim())) milliseconds = Number(value.trim());
  if (milliseconds === undefined || !Number.isFinite(milliseconds) || milliseconds <= 0) return undefined;
  const date = new Date(milliseconds);
  return Number.isFinite(date.getTime()) && date.getTime() > 0 ? date : undefined;
}

function parseMessageTimestamp(value: unknown): Date | undefined {
  if (value instanceof Date) return dateFromEpochMs(value.getTime());
  if (typeof value === "number") return dateFromEpochMs(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    // Reject local display strings such as "05:07 PM"; only ISO-like dates.
    if (!/^\d{4}-\d{2}-\d{2}(?:[T ]|$)/.test(trimmed)) return undefined;
    const milliseconds = Date.parse(trimmed);
    return dateFromEpochMs(milliseconds);
  }
  return undefined;
}

function dateFromMessageID(id: unknown): Date | undefined {
  if (typeof id !== "string") return undefined;
  const match = /(?:^|[-_])(\d{13})(?:[-_]|$)/.exec(id);
  if (match === null) return undefined;
  return dateFromEpochMs(Number(match[1]));
}

function dateFromChatDirectoryName(name: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})[-:](\d{2})[-:](\d{2})(?:\.(\d{1,3}))?Z$/.exec(name);
  if (match === null) return undefined;
  const [, year, month, day, hour, minute, second, fraction] = match;
  const milliseconds = fraction === undefined ? 0 : Number(fraction.padEnd(3, "0"));
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}.${String(milliseconds).padStart(3, "0")}Z`;
  return dateFromEpochMs(Date.parse(iso));
}

function resolveCliTimestamp(
  message: Record<string, unknown>,
  chatID: string,
  fallbackMtime: Date,
): Date | undefined {
  return (
    parseMessageTimestamp(message.timestamp) ??
    dateFromMessageID(message.id) ??
    dateFromChatDirectoryName(chatID) ??
    dateFromEpochMs(fallbackMtime.getTime())
  );
}

function readStringPath(value: unknown, path: ReadonlyArray<string>): string | undefined {
  let current: unknown = value;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return typeof current === "string" ? current : undefined;
}

function matchingAgentType(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return FREE_AGENT_TYPE.test(trimmed) ? trimmed : undefined;
  }
  const paths: ReadonlyArray<ReadonlyArray<string>> = [
    ["sessionState", "mainAgentState", "agentType"],
    ["runState", "sessionState", "mainAgentState", "agentType"],
    ["mainAgentState", "agentType"],
    ["state", "sessionState", "mainAgentState", "agentType"],
    ["agentType"],
  ];
  for (const path of paths) {
    const candidate = readStringPath(value, path);
    if (candidate === undefined) continue;
    const trimmed = candidate.trim();
    if (FREE_AGENT_TYPE.test(trimmed)) return trimmed;
  }
  return undefined;
}

function runStateContext(parsed: unknown): { readonly marked: boolean; readonly project?: string } {
  const marked = matchingAgentType(parsed) !== undefined;
  let project: string | undefined;
  if (isRecord(parsed)) {
    const sessionState = isRecord(parsed.sessionState) ? parsed.sessionState : undefined;
    const runState = isRecord(parsed.runState) ? parsed.runState : undefined;
    const nestedRunSessionState =
      runState !== undefined && isRecord(runState.sessionState) ? runState.sessionState : undefined;
    const fileContexts = [
      sessionState !== undefined && isRecord(sessionState.fileContext) ? sessionState.fileContext : undefined,
      nestedRunSessionState !== undefined && isRecord(nestedRunSessionState.fileContext)
        ? nestedRunSessionState.fileContext
        : undefined,
      isRecord(parsed.fileContext) ? parsed.fileContext : undefined,
    ];
    for (const fileContext of fileContexts) {
      if (fileContext === undefined) continue;
      project = cleanProject(fileContext.cwd) ?? cleanProject(fileContext.projectRoot);
      if (project !== undefined) break;
    }
  }
  return project === undefined ? { marked } : { marked, project };
}

function isAssistant(message: Record<string, unknown>): boolean {
  return message.variant === "ai" || message.role === "assistant";
}

function inRequestedWindow(request: CollectionRequest, createdAt: Date): boolean {
  return request.windows.some((window) => containsInstant(window, createdAt));
}

interface ScanState {
  readonly errors: CollectionError[];
  readonly records: UsageRecord[];
  fileHasError: boolean;
}

function addError(
  state: ScanState,
  error: unknown,
  fallback: "transport" | "protocol" | "invalid-data",
  sessionID: string,
): void {
  state.fileHasError = true;
  state.errors.push(toCollectionError(error, fallback, sessionID));
}

interface AddUsageRecordInput {
  readonly sessionID: string;
  readonly messageID: string;
  readonly messageFallback: string;
  readonly createdAt: Date;
  readonly model: string;
  readonly tokens: TokenComponents;
  readonly project?: string;
  readonly tokenRevision?: string;
}

function addUsageRecord(state: ScanState, request: CollectionRequest, input: AddUsageRecordInput): void {
  if (!inRequestedWindow(request, input.createdAt)) return;
  if (allZero(input.tokens)) return;
  const sessionID = sanitizeRecordID(input.sessionID, "freebuff");
  try {
    state.records.push(
      createUsageRecord({
        sessionID,
        messageID: sanitizeRecordID(input.messageID, input.messageFallback),
        createdAt: input.createdAt,
        model: input.model,
        tokens: input.tokens,
        observedAt: new Date(request.capturedAt.getTime()),
        completeness: "final",
        provider: "freebuff",
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(input.tokenRevision === undefined ? {} : { tokenRevision: input.tokenRevision }),
      }),
    );
  } catch (error) {
    addError(state, error, "invalid-data", sessionID);
  }
}

function readRootFreebuffModel(root: string, cache: Map<string, string | undefined>): string | undefined {
  if (cache.has(root)) return cache.get(root);
  let model: string | undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(root, "settings.json"), "utf8")) as unknown;
    if (isRecord(parsed) && typeof parsed.freebuffModel === "string") {
      const trimmed = parsed.freebuffModel.trim();
      if (trimmed.length > 0) model = trimmed;
    }
  } catch {
    model = undefined;
  }
  cache.set(root, model);
  return model;
}

function sqliteRowID(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "bigint") return value.toString();
  return undefined;
}

function isTruthySponsored(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized.length > 0 && normalized !== "0" && normalized !== "false" && normalized !== "null";
  }
  return Boolean(value);
}

function isNonEmptyByok(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized.length > 0 && normalized !== "null";
  }
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "boolean") return value;
  return false;
}

function readDesktopDefaultHarness(projectsDirectory: string): string {
  try {
    const parsed = JSON.parse(
      readFileSync(join(dirname(projectsDirectory), "state.json"), "utf8"),
    ) as unknown;
    if (isRecord(parsed) && typeof parsed.agentHarness === "string") {
      const normalized = parsed.agentHarness.trim().toLowerCase();
      if (normalized.length > 0) return normalized;
    }
  } catch {
    // Missing or corrupt desktop state defaults to codebuff.
  }
  return "codebuff";
}

function effectiveDesktopHarness(row: Record<string, unknown>, defaultHarness: string): string {
  if (isTruthySponsored(row.sponsored) || isNonEmptyByok(row.byok_connection)) return "codebuff";
  const raw = typeof row.harness_id === "string" ? row.harness_id.trim().toLowerCase() : "";
  if (raw === "claude-code" || raw === "codex") return raw;
  if (raw === "codebuff") return "codebuff";
  return defaultHarness;
}

function desktopModel(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "unknown";
}

function processDesktopMessageRow(
  row: Record<string, unknown>,
  state: ScanState,
  request: CollectionRequest,
  dbDirectoryName: string,
  defaultHarness: string,
): void {
  if (effectiveDesktopHarness(row, defaultHarness) !== "codebuff") return;
  const metricsRaw = row.metrics_json;
  if (typeof metricsRaw !== "string" || metricsRaw.trim().length === 0) return;
  let metrics: unknown;
  try {
    metrics = JSON.parse(metricsRaw);
  } catch {
    return;
  }
  if (!isRecord(metrics) || !isRecord(metrics.usage)) return;
  const tokens = desktopTokens(metrics.usage);
  if (tokens === null || allZero(tokens)) return;
  const threadID = sqliteRowID(row.thread_id);
  if (threadID === undefined) return;
  const createdAt = dateFromEpochMs(row.ts);
  if (createdAt === undefined) return;
  const sequence = sqliteRowID(row.seq) ?? createdAt.getTime().toString();
  const project = cleanProject(row.project_path) ?? dbDirectoryName;
  addUsageRecord(state, request, {
    sessionID: `${dbDirectoryName}-${threadID}`,
    messageID: `msg-${sequence}`,
    messageFallback: createdAt.getTime().toString(),
    createdAt,
    model: desktopModel(row.model),
    tokens,
    project,
  });
}

function receiptHarnessAllowed(manager: Record<string, unknown>): boolean {
  const raw = manager.harnessId ?? manager.harness_id;
  if (raw === undefined || raw === null) return true;
  if (typeof raw !== "string") return false;
  const normalized = raw.trim().toLowerCase();
  return normalized.length === 0 || normalized === "default" || normalized === "codebuff";
}

function processDesktopReceiptRow(
  row: Record<string, unknown>,
  state: ScanState,
  request: CollectionRequest,
  dbDirectoryName: string,
): void {
  const managerRaw = row.manager_json;
  if (typeof managerRaw !== "string" || managerRaw.trim().length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(managerRaw);
  } catch {
    return;
  }
  if (!isRecord(parsed)) return;
  // manager_json normally holds the manager object directly; tolerate a
  // nested { manager: {...} } wrapper when no direct usage object exists.
  const manager = isRecord(parsed.manager) && !isRecord(parsed.usage) ? parsed.manager : parsed;
  if (!receiptHarnessAllowed(manager)) return;
  if (!isRecord(manager.usage)) return;
  const tokens = desktopTokens(manager.usage);
  if (tokens === null || allZero(tokens)) return;
  const threadID = sqliteRowID(row.thread_id);
  if (threadID === undefined) return;
  const receiptID = sqliteRowID(row.id);
  if (receiptID === undefined) return;
  const createdAt =
    dateFromEpochMs(manager.finishedAt) ??
    dateFromEpochMs(row.updated_at) ??
    dateFromEpochMs(row.created_at);
  if (createdAt === undefined) return;
  const managerModel =
    typeof manager.model === "string" && manager.model.trim().length > 0 ? manager.model.trim() : undefined;
  const project = cleanProject(row.project_path) ?? dbDirectoryName;
  addUsageRecord(state, request, {
    sessionID: `${dbDirectoryName}-${threadID}`,
    messageID: `receipt-${receiptID}`,
    messageFallback: createdAt.getTime().toString(),
    createdAt,
    model: managerModel ?? desktopModel(row.model),
    tokens,
    project,
    tokenRevision: `desktop:${threadID}:receipt:${receiptID}`,
  });
}

async function processDesktopDatabase(
  dbFile: string,
  DatabaseSync: typeof import("node:sqlite").DatabaseSync,
  request: CollectionRequest,
  defaultHarness: string,
): Promise<{ readonly state: ScanState; readonly pageRead: boolean }> {
  const dbDirectoryName = sanitizeRecordID(basename(dirname(dbFile)), "freebuff-desktop");
  const state: ScanState = { errors: [], records: [], fileHasError: false };
  let tempDirectory: string | undefined;
  let db: import("node:sqlite").DatabaseSync | null = null;
  let pageRead = false;

  try {
    tempDirectory = await nodeFs.mkdtemp(join(tmpdir(), "oc2token-freebuff-"));
    const tempDbPath = join(tempDirectory, "desktop-v2.db");
    await nodeFs.copyFile(dbFile, tempDbPath);
    for (const suffix of ["-wal", "-shm"]) {
      const sourceSidecar = `${dbFile}${suffix}`;
      try {
        const sidecarStats = await nodeFs.lstat(sourceSidecar);
        if (sidecarStats.isSymbolicLink() || !sidecarStats.isFile()) continue;
        await nodeFs.copyFile(sourceSidecar, `${tempDbPath}${suffix}`);
      } catch (error) {
        if (isCancellationError(error)) throw cancellationError();
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") throw error;
      }
    }

    db = new DatabaseSync(tempDbPath, { readOnly: true });
    try {
      (db as unknown as { exec?: (sql: string) => void }).exec?.("PRAGMA busy_timeout = 1000");
    } catch {
      // ignore busy_timeout option errors
    }

    const threadColumns = new Set<string>();
    const columnRows = db
      .prepare("PRAGMA table_info(threads)")
      .all() as unknown as Array<{ readonly name?: unknown }>;
    for (const row of columnRows) {
      if (typeof row.name === "string") threadColumns.add(row.name);
    }
    const harnessExpression = threadColumns.has("harness_id") ? "t.harness_id" : "NULL";
    const sponsoredExpression = threadColumns.has("sponsored") ? "t.sponsored" : "NULL";
    const byokExpression = threadColumns.has("byok_connection") ? "t.byok_connection" : "NULL";

    const messagesStatement = db.prepare(
      `SELECT m.seq AS seq, m.thread_id AS thread_id, m.role AS role, m.metrics_json AS metrics_json, m.ts AS ts, ` +
        `t.model AS model, t.project_path AS project_path, ${harnessExpression} AS harness_id, ` +
        `${sponsoredExpression} AS sponsored, ${byokExpression} AS byok_connection ` +
        `FROM messages m JOIN threads t ON t.id = m.thread_id ` +
        `WHERE m.role = 'assistant' ORDER BY m.seq`,
    );
    for (const row of messagesStatement.iterate() as unknown as Iterable<Record<string, unknown>>) {
      assertNotAborted(request.signal);
      processDesktopMessageRow(row, state, request, dbDirectoryName, defaultHarness);
    }

    const hasReceiptsTable =
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auto_run_decision_receipts' LIMIT 1",
        )
        .get() !== undefined;
    if (hasReceiptsTable) {
      // Deliberately never select outcome_json: its usage duplicates manager usage.
      const receiptsStatement = db.prepare(
        `SELECT r.id AS id, r.thread_id AS thread_id, r.manager_json AS manager_json, ` +
          `r.updated_at AS updated_at, r.created_at AS created_at, ` +
          `t.model AS model, t.project_path AS project_path, ${harnessExpression} AS harness_id, ` +
          `${sponsoredExpression} AS sponsored, ${byokExpression} AS byok_connection ` +
          `FROM auto_run_decision_receipts r JOIN threads t ON t.id = r.thread_id ORDER BY r.id`,
      );
      for (const row of receiptsStatement.iterate() as unknown as Iterable<Record<string, unknown>>) {
        assertNotAborted(request.signal);
        processDesktopReceiptRow(row, state, request, dbDirectoryName);
      }
    }

    pageRead = true;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
    if (tempDirectory !== undefined) {
      try {
        await nodeFs.rm(tempDirectory, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }

  return { state, pageRead };
}

/**
 * Native Freebuff scanner: Freebuff CLI chat JSON under the manicode roots and
 * Freebuff Desktop SQLite databases. Shared manicode roots also contain paid
 * Codebuff chats, so CLI chats require a positive `base<N>-free*` marker.
 */
export async function collectFreebuff(
  request: CollectionRequest,
  options: FreebuffCollectionOptions = {},
): Promise<CollectionResult> {
  assertNotAborted(request.signal);
  if (request.windows.length === 0) {
    throw new DomainError("invalid-window", "Collection request must contain at least one usage window");
  }

  const errors: CollectionError[] = [];
  const reducer = new UsageRecordReducer();
  let sessionsScanned = 0;
  let sessionsSkipped = 0;
  let pagesRead = 0;

  // Source A — Freebuff CLI chats.
  const roots = options.cliRoots ?? defaultFreebuffCliRoots();
  const cliEntries: ReturnType<typeof discoverFreebuffCliChatEntries> = [];
  const seenCliFiles = new Set<string>();
  for (const root of roots) {
    assertNotAborted(request.signal);
    for (const entry of discoverFreebuffCliChatEntries(root)) {
      if (seenCliFiles.has(entry.filePath)) continue;
      seenCliFiles.add(entry.filePath);
      cliEntries.push(entry);
    }
  }
  cliEntries.sort((left, right) => left.filePath.localeCompare(right.filePath));

  const rootModelCache = new Map<string, string | undefined>();

  for (const entry of cliEntries) {
    assertNotAborted(request.signal);
    const fallbackSessionID = sanitizeRecordID(`${entry.projectDirectory}-${entry.chatID}`, "freebuff-cli");
    const state: ScanState = { errors: [], records: [], fileHasError: false };

    let content: string;
    let fallbackMtime: Date;
    try {
      const stats = await nodeFs.stat(entry.filePath);
      if (stats.size > MAX_CHAT_BYTES) {
        sessionsSkipped += 1;
        errors.push(
          toCollectionError(
            new DomainError("invalid-data", `Freebuff chat file exceeds ${MAX_CHAT_BYTES} bytes`, {
              sessionID: fallbackSessionID,
            }),
            "invalid-data",
            fallbackSessionID,
          ),
        );
        continue;
      }
      fallbackMtime = stats.mtime;
      content = await nodeFs.readFile(entry.filePath, "utf8");
      pagesRead += 1;
    } catch (error) {
      if (isCancellationError(error)) throw cancellationError();
      sessionsSkipped += 1;
      errors.push(toCollectionError(error, "transport", fallbackSessionID));
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      addError(state, error, "invalid-data", fallbackSessionID);
      errors.push(...state.errors);
      sessionsSkipped += 1;
      continue;
    }

    let messages: unknown[];
    if (Array.isArray(parsed)) {
      messages = parsed;
    } else if (isRecord(parsed) && Array.isArray(parsed.messages)) {
      messages = parsed.messages;
    } else {
      addError(
        state,
        new DomainError("invalid-data", "Freebuff chat-messages file is not a JSON array", {
          sessionID: fallbackSessionID,
        }),
        "invalid-data",
        fallbackSessionID,
      );
      errors.push(...state.errors);
      sessionsSkipped += 1;
      continue;
    }

    let runState: { readonly marked: boolean; readonly project?: string } = { marked: false };
    try {
      const runStatePath = join(entry.chatDirectory, "run-state.json");
      const stats = await nodeFs.stat(runStatePath);
      if (stats.isFile() && stats.size <= MAX_CHAT_BYTES) {
        const raw = await nodeFs.readFile(runStatePath, "utf8");
        runState = runStateContext(JSON.parse(raw) as unknown);
      }
    } catch {
      // Missing or corrupt run-state is not a chat read failure; message metadata may still mark it.
    }

    let marked = runState.marked;
    if (!marked) {
      for (const rawMessage of messages) {
        if (!isRecord(rawMessage) || !isAssistant(rawMessage)) continue;
        const metadata = isRecord(rawMessage.metadata) ? rawMessage.metadata : undefined;
        if (metadata !== undefined && matchingAgentType(metadata) !== undefined) {
          marked = true;
          break;
        }
      }
    }
    if (!marked) {
      // Shared manicode root: unmarked paid Codebuff chats are not guessed.
      sessionsScanned += 1;
      continue;
    }

    const settingsModel = readRootFreebuffModel(entry.root, rootModelCache);
    const project = runState.project ?? cleanProject(entry.projectDirectory) ?? entry.projectDirectory;
    let pendingUserChars = 0;

    for (let index = 0; index < messages.length; index += 1) {
      assertNotAborted(request.signal);
      const rawMessage = messages[index];
      if (!isRecord(rawMessage)) continue;
      if (isUser(rawMessage)) {
        pendingUserChars = addCharCount(pendingUserChars, userContentChars(rawMessage));
        continue;
      }
      if (!isAssistant(rawMessage)) continue;
      const metadata = isRecord(rawMessage.metadata) ? rawMessage.metadata : undefined;
      const usage = metadata !== undefined && isRecord(metadata.usage) ? metadata.usage : undefined;
      const exactTokens = usage === undefined ? null : cliTokens(usage);
      let tokens: TokenComponents;
      if (exactTokens !== null) {
        tokens = exactTokens;
      } else {
        if (isDividerAssistant(rawMessage)) continue;
        // Older Freebuff CLI versions omit metadata.usage. Estimation at ~4
        // chars/token from message/tool text is the only local signal there;
        // exact metadata.usage and Desktop persisted counters remain exact.
        tokens = estimateCliTokens(rawMessage, pendingUserChars);
      }
      pendingUserChars = 0;
      if (allZero(tokens)) continue;
      const createdAt = resolveCliTimestamp(rawMessage, entry.chatID, fallbackMtime);
      if (createdAt === undefined) continue;
      const metadataModel =
        metadata !== undefined && typeof metadata.model === "string" ? metadata.model.trim() : "";
      const model = metadataModel.length > 0 ? metadataModel : (settingsModel ?? "unknown");
      const rawMessageID =
        typeof rawMessage.id === "string" && rawMessage.id.trim().length > 0 ? rawMessage.id : String(index);
      addUsageRecord(state, request, {
        sessionID: fallbackSessionID,
        messageID: rawMessageID,
        messageFallback: String(index),
        createdAt,
        model,
        tokens,
        project,
      });
    }

    for (const record of state.records) reducer.upsert(record);
    errors.push(...state.errors);
    if (state.fileHasError) sessionsSkipped += 1;
    else sessionsScanned += 1;
  }

  // Source B — Freebuff Desktop SQLite databases.
  const desktopProjectsDirectory = options.desktopProjectsDirectory ?? defaultFreebuffDesktopProjectsDirectory();
  const dbFiles = discoverFreebuffDesktopDatabases(desktopProjectsDirectory);
  const DatabaseSync = getDatabaseSync();

  if (dbFiles.length > 0 && DatabaseSync === null) {
    sessionsSkipped += dbFiles.length;
    errors.push(
      toCollectionError(
        new DomainError("unknown", getSqliteLoadError()),
        "unknown",
        "freebuff-desktop",
      ),
    );
  } else if (DatabaseSync !== null) {
    const defaultHarness = readDesktopDefaultHarness(desktopProjectsDirectory);
    for (const dbFile of dbFiles) {
      assertNotAborted(request.signal);
      const dbDirectoryName = sanitizeRecordID(basename(dirname(dbFile)), "freebuff-desktop");
      try {
        const outcome = await processDesktopDatabase(dbFile, DatabaseSync, request, defaultHarness);
        for (const record of outcome.state.records) reducer.upsert(record);
        errors.push(...outcome.state.errors);
        if (outcome.pageRead) pagesRead += 1;
        if (outcome.state.fileHasError) sessionsSkipped += 1;
        else sessionsScanned += 1;
      } catch (error) {
        if (isCancellationError(error)) throw cancellationError();
        sessionsSkipped += 1;
        errors.push(toCollectionError(error, "invalid-data", dbDirectoryName));
      }
    }
  }

  assertNotAborted(request.signal);

  return buildRecordResult({
    capturedAt: request.capturedAt,
    windows: request.windows,
    source: "freebuff",
    records: reducer.records(),
    sessionsDiscovered: cliEntries.length + dbFiles.length,
    sessionsScanned,
    sessionsSkipped,
    pagesRead,
    errors,
  });
}
