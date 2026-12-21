import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";

import { UsageRecordReducer } from "../accounting/reducer.js";
import {
  cancellationError,
  containsInstant,
  createUsageRecord,
  DomainError,
  isCancellationError,
  toCollectionError,
  type CollectionError,
  type CollectionRequest,
  type CollectionResult,
  type TokenComponents,
  type UsageRecord,
} from "../domain/index.js";
import { buildRecordResult } from "../usage/record-result.js";
import { discoverVibeSessionFiles } from "./discovery.js";

const MAX_SESSION_BYTES = 256 * 1024 * 1024;

interface VibeUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
}

interface ActionCandidate {
  readonly actionID: string;
  readonly usage: VibeUsage;
  readonly sequence: number;
  readonly order: number;
  readonly createdAt?: Date;
}

interface UsageSnapshot {
  readonly usage: VibeUsage;
  readonly sequence: number;
  readonly order: number;
  readonly createdAt?: Date;
  readonly hasCacheWrite: boolean;
  readonly hasReasoning: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(content: string, label: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    // JSON parser messages can include a source snippet. Keep prompts, tool
    // input, and other session content out of coverage errors and snapshots.
    throw new DomainError("invalid-data", `${label} is not valid JSON`);
  }
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason = signal.reason;
    throw cancellationError(reason instanceof Error ? reason.message : undefined);
  }
}

function sanitizeRecordID(value: string, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f/]/g, "_").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

function parseDate(value: unknown): Date | undefined {
  let date: Date;
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = Math.abs(value) < 100_000_000_000 ? value * 1_000 : value;
    date = new Date(milliseconds);
  } else if (typeof value === "string" && value.trim().length > 0) {
    date = new Date(value);
  } else {
    return undefined;
  }
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function field(record: Record<string, unknown>, snake: string, camel: string): unknown {
  return snake in record ? record[snake] : record[camel];
}

function optionalCount(record: Record<string, unknown>, snake: string, camel: string): number | undefined {
  const value = field(record, snake, camel);
  return value === undefined ? 0 : count(value);
}

function hasField(record: Record<string, unknown>, snake: string, camel: string): boolean {
  return snake in record || camel in record;
}

/** Read both Vibe's wire format and its camelCase projection snapshot. */
function parseUsage(value: unknown): VibeUsage | undefined {
  if (!isRecord(value)) return undefined;
  const inputTokens = count(field(value, "input_tokens", "inputTokens"));
  const outputTokens = count(field(value, "output_tokens", "outputTokens"));
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cachedInputTokens = optionalCount(value, "cached_input_tokens", "cachedInputTokens");
  const cacheWriteTokens = optionalCount(value, "cache_write_tokens", "cacheWriteTokens");
  const reasoningTokens = optionalCount(value, "reasoning_tokens", "reasoningTokens");
  if (cachedInputTokens === undefined || cacheWriteTokens === undefined || reasoningTokens === undefined)
    return undefined;
  return { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, reasoningTokens };
}

/**
 * Vibe includes cached and cache-written input in `input_tokens`, and reasoning
 * in `output_tokens`. OC2Token's five buckets are disjoint, so remove both
 * subsets from their inclusive parents before creating the canonical record.
 */
function tokensForUsage(usage: VibeUsage): TokenComponents {
  const cacheRead = Math.min(usage.cachedInputTokens, usage.inputTokens);
  const cacheWrite = Math.min(usage.cacheWriteTokens, usage.inputTokens - cacheRead);
  const reasoning = Math.min(usage.reasoningTokens, usage.outputTokens);
  return {
    input: usage.inputTokens - cacheRead - cacheWrite,
    output: usage.outputTokens - reasoning,
    reasoning,
    cacheRead,
    cacheWrite,
  };
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function firstDate(record: Record<string, unknown>, keys: readonly string[]): Date | undefined {
  for (const key of keys) {
    const date = parseDate(record[key]);
    if (date !== undefined) return date;
  }
  return undefined;
}

function inRequestedWindow(request: CollectionRequest, createdAt: Date): boolean {
  return request.windows.some((window) => containsInstant(window, createdAt));
}

function actionIDFromEntryID(id: string): string {
  if (id.startsWith("assistant-")) return id.slice("assistant-".length);
  if (id.startsWith("reasoning-")) return id.slice("reasoning-".length).replace(/-\d+$/, "");
  return id;
}

function actionUsageValue(entry: Record<string, unknown>): unknown {
  const payload = isRecord(entry.payload) ? entry.payload : undefined;
  const result = payload !== undefined && isRecord(payload.result) ? payload.result : undefined;
  const completion = result !== undefined && isRecord(result.result) ? result.result : undefined;
  return completion?.usage ?? result?.usage;
}

function actionIDFromResult(entry: Record<string, unknown>): string | undefined {
  const payload = isRecord(entry.payload) ? entry.payload : undefined;
  const result = payload !== undefined && isRecord(payload.result) ? payload.result : undefined;
  const completion = result !== undefined && isRecord(result.result) ? result.result : undefined;
  return (
    firstString(payload ?? {}, ["action_id", "actionId"]) ??
    firstString(entry, ["action_id", "actionId"]) ??
    firstString(result ?? {}, ["action_id", "actionId"]) ??
    firstString(completion ?? {}, ["action_id", "actionId"])
  );
}

function projectionSnapshots(entry: Record<string, unknown>, order: number): UsageSnapshot[] {
  if (entry.type !== "projection_delta" || !isRecord(entry.payload) || !Array.isArray(entry.payload.delta)) return [];
  const snapshots: UsageSnapshot[] = [];
  for (const item of entry.payload.delta) {
    if (!isRecord(item) || !isRecord(item.state) || !isRecord(item.state.session)) continue;
    const session = item.state.session;
    const rawUsage = session.tokenUsage ?? session.token_usage;
    const usage = parseUsage(rawUsage);
    if (usage === undefined) continue;
    const usageRecord = isRecord(rawUsage) ? rawUsage : undefined;
    snapshots.push({
      usage,
      sequence: count(entry.sequence) ?? order,
      order,
      createdAt:
        firstDate(session, ["updatedAt", "updated_at", "createdAt", "created_at"]) ??
        firstDate(entry, ["createdAt", "created_at", "timestamp", "updatedAt"]),
      hasCacheWrite: usageRecord !== undefined && hasField(usageRecord, "cache_write_tokens", "cacheWriteTokens"),
      hasReasoning: usageRecord !== undefined && hasField(usageRecord, "reasoning_tokens", "reasoningTokens"),
    });
  }
  return snapshots;
}

function emptyUsage(): VibeUsage {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
}

function hasUsage(usage: VibeUsage): boolean {
  return usage.inputTokens > 0 || usage.outputTokens > 0;
}

function sumUsage(usages: ReadonlyArray<VibeUsage>): VibeUsage {
  return usages.reduce(
    (sum, usage) => ({
      inputTokens: sum.inputTokens + usage.inputTokens,
      outputTokens: sum.outputTokens + usage.outputTokens,
      cachedInputTokens: sum.cachedInputTokens + usage.cachedInputTokens,
      cacheWriteTokens: sum.cacheWriteTokens + usage.cacheWriteTokens,
      reasoningTokens: sum.reasoningTokens + usage.reasoningTokens,
    }),
    emptyUsage(),
  );
}

function subtractUsage(left: VibeUsage, right: VibeUsage): VibeUsage | undefined {
  const result = {
    inputTokens: left.inputTokens - right.inputTokens,
    outputTokens: left.outputTokens - right.outputTokens,
    cachedInputTokens: left.cachedInputTokens - right.cachedInputTokens,
    cacheWriteTokens: left.cacheWriteTokens - right.cacheWriteTokens,
    reasoningTokens: left.reasoningTokens - right.reasoningTokens,
  };
  return Object.values(result).every((value) => value >= 0) ? result : undefined;
}

/**
 * A projection snapshot is cumulative, while action results are per-call.
 * The non-negative residual is usage that predates the retained action
 * records (normally the session's initial checkpoint). Never add a residual
 * when the snapshot is older than the action sum or its subsets disagree.
 */
function nextSnapshotAtOrAfter(snapshots: ReadonlyArray<UsageSnapshot>, sequence: number): UsageSnapshot | undefined {
  let low = 0;
  let high = snapshots.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (snapshots[middle]!.sequence < sequence) low = middle + 1;
    else high = middle;
  }
  for (let index = low; index < snapshots.length; index += 1) {
    if (snapshots[index]!.createdAt !== undefined) return snapshots[index];
  }
  return undefined;
}

function residualUsage(
  target: VibeUsage,
  actions: ReadonlyArray<VibeUsage>,
  hasCacheWrite: boolean,
  hasReasoning: boolean,
): VibeUsage | undefined {
  const sum = sumUsage(actions);
  const inputTokens = target.inputTokens - sum.inputTokens;
  const outputTokens = target.outputTokens - sum.outputTokens;
  const cachedInputTokens = target.cachedInputTokens - sum.cachedInputTokens;
  const cacheWriteTokens = hasCacheWrite ? target.cacheWriteTokens - sum.cacheWriteTokens : 0;
  const reasoningTokens = hasReasoning ? target.reasoningTokens - sum.reasoningTokens : 0;
  if (
    inputTokens < 0 ||
    outputTokens < 0 ||
    cachedInputTokens < 0 ||
    cacheWriteTokens < 0 ||
    reasoningTokens < 0 ||
    cachedInputTokens + cacheWriteTokens > inputTokens ||
    reasoningTokens > outputTokens
  )
    return undefined;
  return { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, reasoningTokens };
}

interface SnapshotDelta {
  readonly messageID: string;
  readonly createdAt?: Date;
  readonly usage: VibeUsage;
}

/**
 * Convert cumulative snapshots into non-negative residual deltas. Action
 * results are subtracted only when their sequence precedes the snapshot, so
 * usage missing from a rotated journal is assigned to the snapshot interval
 * where it actually appeared.
 */
function snapshotDeltaRecords(
  snapshots: ReadonlyArray<UsageSnapshot>,
  actions: ReadonlyArray<ActionCandidate>,
): SnapshotDelta[] | undefined {
  const deltas: SnapshotDelta[] = [];
  let previous = emptyUsage();
  for (const snapshot of snapshots) {
    const residual = residualUsage(
      snapshot.usage,
      actions.filter((action) => action.sequence <= snapshot.sequence).map((action) => action.usage),
      snapshot.hasCacheWrite,
      snapshot.hasReasoning,
    );
    if (residual === undefined) return undefined;
    const delta = subtractUsage(residual, previous);
    if (delta === undefined) return undefined;
    if (hasUsage(delta)) {
      deltas.push({
        messageID: deltas.length === 0 ? "snapshot-baseline" : `snapshot-${snapshot.sequence}-${snapshot.order}`,
        createdAt: snapshot.createdAt,
        usage: delta,
      });
    }
    previous = residual;
  }
  return deltas;
}

async function readJournal(
  sessionDirectory: string,
  sessionID: string,
  errors: CollectionError[],
): Promise<{ entries: Record<string, unknown>[]; pagesRead: number }> {
  const journalDirectory = join(sessionDirectory, "journal");
  let names;
  try {
    names = await fs.readdir(journalDirectory, { withFileTypes: true });
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return { entries: [], pagesRead: 0 };
    throw error;
  }
  const files = names
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith(".jsonl"))
    .map((entry) => entry.name)
    .sort();
  const entries: Record<string, unknown>[] = [];
  let pagesRead = 0;
  for (const name of files) {
    const content = await fs.readFile(join(journalDirectory, name), "utf8");
    pagesRead += 1;
    for (const rawLine of content.split("\n")) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      try {
        const parsed: unknown = parseJson(line, "Vibe journal line");
        if (!isRecord(parsed)) throw new DomainError("invalid-data", "Vibe journal line is not an object");
        entries.push(parsed);
      } catch (error) {
        errors.push(toCollectionError(error, "invalid-data", sessionID));
      }
    }
  }
  return { entries, pagesRead };
}

async function readJsonFile(path: string): Promise<Record<string, unknown>> {
  const stat = await fs.stat(path);
  if (stat.size > MAX_SESSION_BYTES) throw new DomainError("invalid-data", "Vibe generation file is too large");
  const parsed: unknown = parseJson(await fs.readFile(path, "utf8"), "Vibe generation file");
  if (!isRecord(parsed)) throw new DomainError("invalid-data", "Vibe generation file is not an object");
  return parsed;
}

async function readGenerationSnapshots(
  sessionDirectory: string,
  sessionID: string,
  errors: CollectionError[],
  orderStart: number,
): Promise<{ snapshots: UsageSnapshot[]; pagesRead: number; nextOrder: number }> {
  const generationsDirectory = join(sessionDirectory, "generations");
  let names;
  try {
    names = await fs.readdir(generationsDirectory, { withFileTypes: true });
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return { snapshots: [], pagesRead: 0, nextOrder: orderStart };
    }
    throw error;
  }
  const directories = names
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort()
    .slice(0, 5_000);
  const snapshots: UsageSnapshot[] = [];
  let pagesRead = 0;
  let order = orderStart;

  for (const directory of directories) {
    const generationDirectory = join(generationsDirectory, directory);
    let manifest: Record<string, unknown> | undefined;
    const manifestPath = join(generationDirectory, "manifest.json");
    try {
      manifest = await readJsonFile(manifestPath);
      pagesRead += 1;
    } catch (error) {
      if (!isRecord(error) || error.code !== "ENOENT") {
        errors.push(toCollectionError(error, "invalid-data", sessionID));
      }
    }
    const manifestSequence = manifest === undefined ? undefined : count(manifest.snapshot_sequence);
    const manifestDate =
      manifest === undefined ? undefined : firstDate(manifest, ["created_at", "createdAt", "updated_at", "updatedAt"]);
    const directorySequence = count(Number(directory));

    for (const filename of ["checkpoint.json", "projection-state.json"]) {
      let parsed: Record<string, unknown>;
      try {
        parsed = await readJsonFile(join(generationDirectory, filename));
        pagesRead += 1;
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT") continue;
        errors.push(toCollectionError(error, "invalid-data", sessionID));
        continue;
      }

      let rawUsage: unknown;
      let usageContainer: Record<string, unknown> = parsed;
      if (filename === "checkpoint.json") {
        // `turn_token_usage` is only the current turn; the committed value is
        // the cumulative checkpoint and is the one safe to reconcile.
        rawUsage = parsed.committed_token_usage;
      } else {
        const snapshot = isRecord(parsed.snapshot) ? parsed.snapshot : undefined;
        usageContainer = snapshot !== undefined && isRecord(snapshot.session) ? snapshot.session : {};
        rawUsage = usageContainer.tokenUsage ?? usageContainer.token_usage;
      }
      const usage = parseUsage(rawUsage);
      if (usage === undefined) {
        if (rawUsage !== undefined && rawUsage !== null) {
          errors.push(
            toCollectionError(
              new DomainError("invalid-data", "Vibe generation usage counters are invalid"),
              "invalid-data",
              sessionID,
            ),
          );
        }
        continue;
      }
      const usageRecord = isRecord(rawUsage) ? rawUsage : undefined;
      const sequence = count(parsed.snapshot_sequence) ?? manifestSequence ?? directorySequence ?? order;
      order += 1;
      snapshots.push({
        usage,
        sequence,
        order,
        createdAt:
          firstDate(usageContainer, ["updatedAt", "updated_at", "createdAt", "created_at"]) ??
          manifestDate ??
          firstDate(parsed, ["created_at", "createdAt", "updated_at", "updatedAt"]),
        hasCacheWrite: usageRecord !== undefined && hasField(usageRecord, "cache_write_tokens", "cacheWriteTokens"),
        hasReasoning: usageRecord !== undefined && hasField(usageRecord, "reasoning_tokens", "reasoningTokens"),
      });
    }
  }
  return { snapshots, pagesRead, nextOrder: order };
}

function makeRecord(
  request: CollectionRequest,
  sessionID: string,
  messageID: string,
  createdAt: Date,
  model: string,
  project: string | undefined,
  usage: VibeUsage,
): UsageRecord {
  return createUsageRecord({
    sessionID,
    messageID: sanitizeRecordID(messageID, `${createdAt.getTime()}`),
    createdAt,
    model,
    tokens: tokensForUsage(usage),
    observedAt: new Date(request.capturedAt.getTime()),
    completeness: "final",
    provider: "vibe",
    ...(project === undefined ? {} : { project }),
  });
}

/** Collect token usage from local Mistral Vibe session metadata and journals. */
export async function collectVibe(request: CollectionRequest, root?: string): Promise<CollectionResult> {
  assertNotAborted(request.signal);
  if (request.windows.length === 0) {
    throw new DomainError("invalid-window", "Collection request must contain at least one usage window");
  }

  const files = discoverVibeSessionFiles(root);
  const errors: CollectionError[] = [];
  const reducer = new UsageRecordReducer();
  let sessionsScanned = 0;
  let sessionsSkipped = 0;
  let pagesRead = 0;

  for (const metaPath of files) {
    assertNotAborted(request.signal);
    const fallbackID = sanitizeRecordID(basename(dirname(metaPath)), "vibe-session");
    const sessionErrors: CollectionError[] = [];
    let meta: Record<string, unknown>;
    try {
      const stat = await fs.stat(metaPath);
      if (stat.size > MAX_SESSION_BYTES) throw new DomainError("invalid-data", "Vibe metadata is too large");
      const parsed: unknown = parseJson(await fs.readFile(metaPath, "utf8"), "Vibe metadata");
      if (!isRecord(parsed)) throw new DomainError("invalid-data", "Vibe metadata is not an object");
      meta = parsed;
    } catch (error) {
      if (isCancellationError(error)) throw cancellationError();
      sessionsSkipped += 1;
      errors.push(toCollectionError(error, "transport", fallbackID));
      continue;
    }

    const sessionID = sanitizeRecordID(firstString(meta, ["session_id", "sessionId"]) ?? fallbackID, fallbackID);
    const config = isRecord(meta.config) ? meta.config : {};
    const model =
      firstString(config, ["model_name", "active_model"]) ??
      firstString(meta, ["model_name", "active_model", "model"]) ??
      "unknown";
    const project = firstString(meta, ["repository_root", "checkout_root", "origin_directory", "cwd"]);
    const startAt = firstDate(meta, ["start_time", "startTime", "created_at", "createdAt"]);
    const endAt = firstDate(meta, ["end_time", "endTime", "updated_at", "updatedAt"]) ?? startAt;
    let journal: { entries: Record<string, unknown>[]; pagesRead: number };
    try {
      journal = await readJournal(dirname(metaPath), sessionID, sessionErrors);
      pagesRead += journal.pagesRead;
    } catch (error) {
      if (isCancellationError(error)) throw cancellationError();
      sessionsSkipped += 1;
      errors.push(...sessionErrors, toCollectionError(error, "transport", sessionID));
      continue;
    }
    pagesRead += 1;

    const timestamps = new Map<string, Date>();
    const candidates: ActionCandidate[] = [];
    const snapshots: UsageSnapshot[] = [];
    let order = 0;
    for (const entry of journal.entries) {
      assertNotAborted(request.signal);
      order += 1;
      if (entry.type === "projection_delta") {
        snapshots.push(...projectionSnapshots(entry, order));
        const payload = isRecord(entry.payload) ? entry.payload : undefined;
        const deltas = payload?.delta;
        if (Array.isArray(deltas)) {
          for (const item of deltas) {
            if (!isRecord(item) || !isRecord(item.entry)) continue;
            const id = firstString(item.entry, ["id"]);
            const createdAt = parseDate(item.entry.createdAt) ?? parseDate(item.entry.created_at);
            if (id === undefined || createdAt === undefined) continue;
            timestamps.set(id, createdAt);
            const actionID = actionIDFromEntryID(id);
            if (!timestamps.has(actionID)) timestamps.set(actionID, createdAt);
          }
        }
      }
      if (entry.type !== "action_result") continue;
      const actionID = actionIDFromResult(entry);
      const rawUsage = actionUsageValue(entry);
      const usage = parseUsage(rawUsage);
      if (actionID === undefined) continue;
      if (usage === undefined) {
        if (rawUsage !== undefined && rawUsage !== null) {
          sessionErrors.push(
            toCollectionError(
              new DomainError("invalid-data", "Vibe action usage counters are invalid"),
              "invalid-data",
              sessionID,
            ),
          );
        }
        continue;
      }
      const payload = isRecord(entry.payload) ? entry.payload : {};
      const sequence = count(entry.sequence) ?? count(payload.sequence) ?? order;
      candidates.push({
        actionID,
        usage,
        sequence,
        order,
        createdAt:
          firstDate(entry, ["createdAt", "created_at", "timestamp", "updatedAt"]) ??
          firstDate(payload, ["createdAt", "created_at", "timestamp", "updatedAt"]),
      });
    }

    try {
      const generation = await readGenerationSnapshots(dirname(metaPath), sessionID, sessionErrors, order);
      snapshots.push(...generation.snapshots);
      pagesRead += generation.pagesRead;
      order = generation.nextOrder;
    } catch (error) {
      if (isCancellationError(error)) throw cancellationError();
      sessionErrors.push(toCollectionError(error, "transport", sessionID));
    }

    // A completion result and its core_input copy describe the same action.
    // Keep only action_result candidates and let the latest sequence win.
    const latest = new Map<string, ActionCandidate>();
    for (const candidate of candidates) {
      const previous = latest.get(candidate.actionID);
      if (
        previous === undefined ||
        candidate.sequence > previous.sequence ||
        (candidate.sequence === previous.sequence && candidate.order > previous.order)
      ) {
        latest.set(candidate.actionID, candidate);
      }
    }

    snapshots.sort((left, right) => left.sequence - right.sequence || left.order - right.order);
    const firstSnapshot = snapshots[0];
    const latestSnapshot = snapshots[snapshots.length - 1];
    const metaUsage = parseUsage(meta.token_usage);
    if (meta.token_usage !== undefined && meta.token_usage !== null && metaUsage === undefined) {
      sessionErrors.push(
        toCollectionError(
          new DomainError("invalid-data", "Vibe metadata usage counters are invalid"),
          "invalid-data",
          sessionID,
        ),
      );
    }
    const metaUsageRecord = isRecord(meta.token_usage) ? meta.token_usage : undefined;
    const targetUsage = latestSnapshot?.usage ?? metaUsage;
    const targetHasCacheWrite =
      latestSnapshot?.hasCacheWrite ??
      (metaUsageRecord !== undefined && hasField(metaUsageRecord, "cache_write_tokens", "cacheWriteTokens"));
    const targetHasReasoning =
      latestSnapshot?.hasReasoning ??
      (metaUsageRecord !== undefined && hasField(metaUsageRecord, "reasoning_tokens", "reasoningTokens"));

    const sessionRecords: UsageRecord[] = [];
    const actionCandidates = [...latest.values()];
    const snapshotDeltas = snapshots.length > 0 ? snapshotDeltaRecords(snapshots, actionCandidates) : undefined;
    try {
      for (const candidate of actionCandidates) {
        const followingSnapshot = nextSnapshotAtOrAfter(snapshots, candidate.sequence);
        const createdAt =
          timestamps.get(candidate.actionID) ??
          timestamps.get(`assistant-${candidate.actionID}`) ??
          candidate.createdAt ??
          followingSnapshot?.createdAt ??
          endAt ??
          startAt ??
          new Date(request.capturedAt.getTime());
        if (!inRequestedWindow(request, createdAt)) continue;
        sessionRecords.push(
          makeRecord(request, sessionID, candidate.actionID, createdAt, model, project, candidate.usage),
        );
      }

      if (snapshotDeltas !== undefined) {
        for (const delta of snapshotDeltas) {
          const createdAt = delta.createdAt ?? endAt ?? startAt ?? new Date(request.capturedAt.getTime());
          if (!inRequestedWindow(request, createdAt)) continue;
          sessionRecords.push(makeRecord(request, sessionID, delta.messageID, createdAt, model, project, delta.usage));
        }
      } else if (actionCandidates.length > 0 && targetUsage !== undefined) {
        const residual = residualUsage(
          targetUsage,
          actionCandidates.map((candidate) => candidate.usage),
          targetHasCacheWrite,
          targetHasReasoning,
        );
        if (residual !== undefined && hasUsage(residual)) {
          const baselineAt = firstSnapshot?.createdAt ?? startAt ?? endAt ?? new Date(request.capturedAt.getTime());
          if (inRequestedWindow(request, baselineAt)) {
            sessionRecords.push(
              makeRecord(request, sessionID, "snapshot-baseline", baselineAt, model, project, residual),
            );
          }
        }
      } else if (actionCandidates.length === 0 && targetUsage !== undefined) {
        const createdAt = latestSnapshot?.createdAt ?? endAt ?? startAt ?? new Date(request.capturedAt.getTime());
        if (inRequestedWindow(request, createdAt)) {
          sessionRecords.push(
            makeRecord(
              request,
              sessionID,
              latestSnapshot === undefined ? "meta" : "snapshot",
              createdAt,
              model,
              project,
              targetUsage,
            ),
          );
        }
      }
    } catch (error) {
      sessionErrors.push(toCollectionError(error, "invalid-data", sessionID));
    }

    reducer.upsertMany(sessionRecords);
    errors.push(...sessionErrors);
    if (sessionErrors.length > 0) sessionsSkipped += 1;
    else sessionsScanned += 1;
  }

  assertNotAborted(request.signal);
  return buildRecordResult({
    capturedAt: request.capturedAt,
    windows: request.windows,
    source: "vibe",
    records: reducer.records(),
    sessionsDiscovered: files.length,
    sessionsScanned,
    sessionsSkipped,
    pagesRead,
    errors,
  });
}
