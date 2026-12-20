import { OpenCode } from "@opencode-ai/client";
import { headers as serviceHeaders, type Endpoint } from "@opencode-ai/client/service";
import { discoverNativeEndpoint } from "./native.js";

export interface LiveTpsEvent {
  readonly type: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface LiveTpsReading {
  readonly tps: number;
  readonly activeSessions: number;
}

export interface LiveTpsSnapshot extends LiveTpsReading {
  readonly available: boolean;
  /** Average TPS over the last 10 minutes of observed token flow. */
  readonly averageTps: number;
}

export interface LiveTpsMeter {
  start(): void;
  stop(): void;
  snapshot(now?: number): LiveTpsSnapshot;
  subscribe?(listener: () => void): () => void;
}

export interface LiveTpsMeterOptions {
  readonly discover?: (signal?: AbortSignal) => Promise<Endpoint | undefined>;
}

/** Raw token-rate window for smooth prompt rises without a full-second lag. */
const RATE_WINDOW_MS = 250;
/** Time constant for fading the last observed rate after token flow stops. */
const DECAY_TAU_MS = 300;
/** Rates below this floor are shown as zero instead of noisy residue. */
const MIN_DISPLAY_TPS = 0.05;
/** Sessions stay active this long after their last token, independent of rate decay. */
const ACTIVE_WINDOW_MS = 2_500;
const AVERAGE_WINDOW_MS = 10 * 60 * 1_000;
const PRUNE_MS = 30_000;
const CHARS_PER_TOKEN = 4;
const MIN_FACTOR = 0.5;
const MAX_FACTOR = 2;
const MIN_CALIBRATION_TOKENS = 10;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 5_000;

interface Sample {
  readonly at: number;
  readonly tokens: number;
}

interface SessionState {
  samples: Sample[];
  factor: number;
  stepTokens: number;
  toolChars: Map<string, number>;
  lastSeen: number;
  lastTokenAt?: number;
  lastRawRate: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Heuristic live rate from streamed characters; exact counts only arrive per step. */
export class TpsAggregator {
  private readonly sessions = new Map<string, SessionState>();
  /** One-second token buckets for the adaptive 10-minute average. */
  private readonly history = new Map<number, number>();

  constructor(private readonly onChange?: () => void) {}

  reset(): void {
    this.sessions.clear();
    this.history.clear();
  }

  ingest(event: LiveTpsEvent, now: number): void {
    const data = asRecord(event.data);
    if (data === undefined) return;
    const sessionID = asString(data.sessionID);
    if (sessionID.length === 0) return;
    const type = event.type;

    if (type === "session.idle") {
      if (this.sessions.delete(sessionID)) this.onChange?.();
      return;
    }

    if (type === "session.step.started") {
      const session = this.session(sessionID, now);
      session.stepTokens = 0;
      session.toolChars.clear();
      return;
    }

    if (type === "session.step.ended") {
      const session = this.sessions.get(sessionID);
      if (session === undefined) return;
      const tokens = asRecord(data.tokens);
      const providerTokens = tokens === undefined ? 0 : asNumber(tokens.output) + asNumber(tokens.reasoning);
      if (providerTokens > 0 && session.stepTokens >= MIN_CALIBRATION_TOKENS) {
        session.factor = clamp(providerTokens / session.stepTokens, MIN_FACTOR, MAX_FACTOR);
      }
      session.stepTokens = 0;
      session.toolChars.clear();
      return;
    }

    if (type === "session.text.delta" || type === "session.reasoning.delta") {
      this.addChars(sessionID, asString(data.delta).length, now);
      return;
    }

    if (type === "session.tool.input.delta") {
      const key = toolKey(data);
      if (key === undefined) return;
      const session = this.session(sessionID, now);
      const added = asString(data.delta).length;
      if (added > 0) {
        session.toolChars.set(key, (session.toolChars.get(key) ?? 0) + added);
        this.addChars(sessionID, added, now);
      }
      return;
    }

    if (type === "session.tool.input.ended") {
      const key = toolKey(data);
      if (key === undefined) return;
      const session = this.session(sessionID, now);
      const text = asString(data.text);
      const counted = session.toolChars.get(key) ?? 0;
      session.toolChars.delete(key);
      // Some servers emit only the completed tool input, not incremental deltas.
      if (text.length > counted) this.addChars(sessionID, text.length - counted, now);
    }
  }

  snapshot(now: number): LiveTpsReading {
    this.pruneHistory(now);
    const cutoff = now - RATE_WINDOW_MS;
    let tps = 0;
    let activeSessions = 0;
    for (const [sessionID, session] of this.sessions) {
      this.pruneSamples(session, cutoff);
      let windowTokens = 0;
      for (const sample of session.samples) windowTokens += sample.tokens;
      let rate = 0;
      if (windowTokens > 0) {
        rate = windowTokens / (RATE_WINDOW_MS / 1_000);
        session.lastRawRate = rate;
      } else if (session.lastRawRate > 0 && session.lastTokenAt !== undefined) {
        const elapsed = Math.max(0, now - session.lastTokenAt - RATE_WINDOW_MS);
        rate = session.lastRawRate * Math.exp(-elapsed / DECAY_TAU_MS);
        if (rate < MIN_DISPLAY_TPS) rate = 0;
      }
      tps += rate;
      if (session.lastTokenAt !== undefined && now - session.lastTokenAt <= ACTIVE_WINDOW_MS) {
        activeSessions += 1;
      }
      if (now - session.lastSeen > PRUNE_MS) this.sessions.delete(sessionID);
    }
    return { tps, activeSessions };
  }

  /** Average TPS over the last 10 minutes, or the observed span when shorter. */
  averageTps(now: number): number {
    this.pruneHistory(now);
    if (this.history.size === 0) return 0;
    let total = 0;
    let firstSecond = Number.POSITIVE_INFINITY;
    for (const [second, tokens] of this.history) {
      total += tokens;
      firstSecond = Math.min(firstSecond, second);
    }
    const from = Math.max(firstSecond * 1_000, now - AVERAGE_WINDOW_MS);
    const elapsedMs = Math.max(1_000, now - from);
    return total / (elapsedMs / 1_000);
  }

  private pruneHistory(now: number): void {
    const cutoffSecond = Math.floor((now - AVERAGE_WINDOW_MS) / 1_000);
    for (const second of this.history.keys()) {
      if (second < cutoffSecond) this.history.delete(second);
    }
  }

  private session(sessionID: string, now: number): SessionState {
    let session = this.sessions.get(sessionID);
    if (session === undefined) {
      session = {
        samples: [],
        factor: 1,
        stepTokens: 0,
        toolChars: new Map(),
        lastSeen: now,
        lastRawRate: 0,
      };
      this.sessions.set(sessionID, session);
    }
    session.lastSeen = now;
    return session;
  }

  private pruneSamples(session: SessionState, cutoff: number): void {
    while (session.samples.length > 0 && session.samples[0]!.at <= cutoff) {
      session.samples.shift();
    }
  }

  private addChars(sessionID: string, chars: number, now: number): void {
    if (chars <= 0) return;
    const session = this.session(sessionID, now);
    const rawTokens = chars / CHARS_PER_TOKEN;
    const tokens = rawTokens * session.factor;
    session.stepTokens += rawTokens;
    session.samples.push({ at: now, tokens });
    session.lastTokenAt = now;
    this.pruneSamples(session, now - RATE_WINDOW_MS);
    let windowTokens = 0;
    for (const sample of session.samples) windowTokens += sample.tokens;
    session.lastRawRate = windowTokens / (RATE_WINDOW_MS / 1_000);
    const second = Math.floor(now / 1_000);
    this.history.set(second, (this.history.get(second) ?? 0) + tokens);
    this.onChange?.();
  }
}

function toolKey(data: Readonly<Record<string, unknown>>): string | undefined {
  const id = asString(data.id);
  if (id.length === 0) return undefined;
  return `${asString(data.assistantMessageID)}:${id}`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
    // Close the race between the initial check and listener registration.
    if (signal.aborted) onAbort();
  });
}

/**
 * Follow OpenCode2's global event stream. One local service backs every TUI
 * window, so this one subscription sees every active session. The number is an
 * estimate: live text deltas are the only real-time signal the server exposes.
 */
export function createLiveTpsMeter(options: LiveTpsMeterOptions = {}): LiveTpsMeter {
  const listeners = new Set<() => void>();
  const notify = (): void => {
    // Snapshot so unsubscribing during notification cannot skip other listeners.
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A broken subscriber must not interrupt the event stream.
      }
    }
  };
  const aggregator = new TpsAggregator(notify);
  const discover =
    options.discover ?? ((signal?: AbortSignal) => discoverNativeEndpoint(signal === undefined ? {} : { signal }));
  let running = false;
  let available = false;
  let lifecycle: AbortController | undefined;
  let subscription: AbortController | undefined;

  async function run(): Promise<void> {
    let delay = RECONNECT_BASE_MS;
    const signal = lifecycle!.signal;
    while (running) {
      subscription = new AbortController();
      try {
        const endpoint = await discover(signal);
        if (endpoint === undefined) throw new Error("OpenCode 2 service not found");
        const client = OpenCode.make({
          baseUrl: endpoint.url,
          headers: serviceHeaders(endpoint) ?? {},
        });
        aggregator.reset();
        notify();
        for await (const event of client.event.subscribe({ signal: subscription.signal })) {
          if (!running) break;
          if (!available) {
            available = true;
            notify();
          }
          delay = RECONNECT_BASE_MS;
          aggregator.ingest(event as LiveTpsEvent, Date.now());
        }
      } catch {
        // A dropped service is expected during restarts; reconnect below.
      }
      if (available) {
        available = false;
        notify();
      }
      subscription = undefined;
      if (!running) break;
      await sleep(delay, signal);
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    }
  }

  return {
    start(): void {
      if (running) return;
      running = true;
      lifecycle = new AbortController();
      void run();
      notify();
    },
    stop(): void {
      if (!running) return;
      running = false;
      lifecycle?.abort();
      subscription?.abort();
      aggregator.reset();
      available = false;
      notify();
    },
    snapshot(now = Date.now()): LiveTpsSnapshot {
      return {
        available,
        ...aggregator.snapshot(now),
        averageTps: aggregator.averageTps(now),
      };
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Combine multiple live TPS meters into a single aggregate reading. */
export function createCompositeLiveTpsMeter(meters: ReadonlyArray<LiveTpsMeter>): LiveTpsMeter {
  return {
    start(): void {
      for (const meter of meters) meter.start();
    },
    stop(): void {
      for (const meter of meters) meter.stop();
    },
    snapshot(now = Date.now()): LiveTpsSnapshot {
      let available = false;
      let tps = 0;
      let activeSessions = 0;
      let averageTps = 0;

      for (const meter of meters) {
        const reading = meter.snapshot(now);
        if (!reading.available) continue;
        available = true;
        tps += reading.tps;
        activeSessions += reading.activeSessions;
        averageTps += reading.averageTps;
      }

      return { available, tps, activeSessions, averageTps };
    },
    subscribe(listener: () => void): () => void {
      const unsubscribes: Array<() => void> = [];
      for (const meter of meters) {
        if (typeof meter.subscribe === "function") {
          unsubscribes.push(meter.subscribe(listener));
        }
      }
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
  };
}
