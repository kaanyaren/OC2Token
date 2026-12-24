import type { UsageTotals } from "../../domain/index.js";
import {
  ANSI,
  ansiEnabled,
  colorEnabled,
  emphasis,
  paint,
  renderInPlace,
  statusColor,
  type AnsiOptions,
  themeCache,
  themeCacheUnderline,
  themeBlue,
  themeCost,
  themeCyan,
  themeGreen,
  themeIn,
  themeInUnderline,
  themeOrange,
  themeOut,
  themeOutUnderline,
  themePurple,
  themeWhite,
  themeYellow,
  zebraRow,
} from "./ansi.js";
import {
  coverageState,
  DASHBOARD_ROW_CAP,
  formatCoverage,
  formatCacheRatio,
  formatCost,
  formatExactTokenCount,
  formatStatusFooter,
  formatTokenBreakdown,
  formatTokenCount,
  safeIdentifier,
  safeLabel,
  stripAnsi,
} from "./format.js";
import {
  DEFAULT_VISIBLE_CARDS,
  DEFAULT_WIDE_CARDS,
  isDerivedCardKind,
  normalizeDashboardSnapshot,
  normalizeLiveTpsRate,
  normalizeVisibleCards,
  type BreakdownTotal,
  type DashboardCardKind,
  type DashboardRenderOptions,
  type DashboardSnapshotInput,
  type DashboardWindow,
  type LiveTpsSize,
  type LiveTpsView,
} from "./types.js";
import { ALL_PROVIDER_KINDS, SETTINGS_ROWS } from "../settings/index.js";
import { resolveAppVersion } from "../../version.js";

export const APP_PADDING = 2;
export const GITHUB_URL = "https://github.com/kaanyaren/OC2Token";
// ANSI/OSC sequences are intentionally matched here so outer padding can
// truncate styled lines by visible width without removing their escapes.
// eslint-disable-next-line no-control-regex
const ANSI_SEQUENCE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/y;

function lineWidth(value: string): number {
  return [...stripAnsi(value)].length;
}

function pad(value: string, width: number): string {
  const gap = Math.max(0, width - lineWidth(value));
  return value + " ".repeat(gap);
}

function truncate(value: string, width: number): string {
  const safe = safeLabel(value, width);
  return lineWidth(safe) <= width ? safe : [...safe].slice(0, Math.max(0, width - 1)).join("") + "…";
}

function truncateExact(value: string, width: number): string {
  // Like truncate but preserves multiple spaces — for trusted breakdown strings
  // where "    " spacing must not be collapsed to " ".
  const len = [...value].length;
  if (len <= width) return value;
  return [...value].slice(0, Math.max(0, width - 1)).join("") + "…";
}

/** Truncate visible terminal width without stripping ANSI styling. */
function truncateVisible(value: string, width: number): string {
  if (lineWidth(value) <= width) return value;
  const target = Math.max(0, width - 1);
  let result = "";
  let index = 0;
  let visible = 0;
  while (index < value.length && visible < target) {
    if (value[index] === "\u001b") {
      ANSI_SEQUENCE.lastIndex = index;
      const escape = ANSI_SEQUENCE.exec(value);
      if (escape?.index === index) {
        result += escape[0];
        index += escape[0].length;
        continue;
      }
    }
    const codePoint = value.codePointAt(index);
    if (codePoint === undefined) break;
    const character = String.fromCodePoint(codePoint);
    result += character;
    index += character.length;
    visible += 1;
  }
  return `${result}…${value.includes("\u001b") ? ANSI.reset : ""}`;
}

function colorizeBreakdown(value: string, enabled: boolean, underline = false): string {
  if (!enabled || value.length === 0) return value;
  // Breakdown arrives as gap-separated tokens like "IN 100    OUT 20    CACHE 0"
  // or compact "IN 100 OUT 20 C 0". truncateExact can cut the string mid-token
  // ("IN 100    OU…"), so color each segment from its label to the next gap,
  // next label, or end of string.
  // Alternatives are longest-first with a trailing-letter guard so truncated
  // fragments ("OU", "CAC") still match without false positives inside words.
  // Legacy short forms ("I", "In", …) are kept as fallbacks.
  const specs: Array<{ labels: string[]; fn: (segment: string, on: boolean) => string }> = [
    { labels: ["IN", "In", "I"], fn: underline ? themeInUnderline : themeIn },
    { labels: ["OUT", "Out", "OU", "O"], fn: underline ? themeOutUnderline : themeOut },
    { labels: ["CACHE", "Cache", "CACH", "CAC", "CA", "C"], fn: underline ? themeCacheUnderline : themeCache },
  ];
  const nextLabel = new RegExp(`\\s+(?=(?:${specs.flatMap((spec) => spec.labels).join("|")})(?![A-Za-z]))`);
  let result = value;
  for (const spec of specs) {
    const match = new RegExp(`\\b(?:${spec.labels.join("|")})(?![A-Za-z])`).exec(result);
    if (!match || match.index === undefined) continue;
    const start = match.index;
    const tail = result.slice(start);
    const stops = [tail.search(/\s{2,}/), tail.search(nextLabel)].filter((index) => index !== -1);
    const end = stops.length === 0 ? result.length : start + Math.min(...stops);
    result = result.slice(0, start) + spec.fn(result.slice(start, end), enabled) + result.slice(end);
  }
  return result;
}

function border(width: number, left: string, fill: string, right: string): string {
  return left + fill.repeat(Math.max(0, width - 2)) + right;
}

function cardTitle(kind: DashboardCardKind): string {
  switch (kind) {
    case "hour": return "LAST 60 MINUTES";
    case "day": return "TODAY";
    case "week": return "THIS WEEK";
    case "month": return "LAST MONTH";
    case "15m": return "LAST 15 MINUTES";
    case "30m": return "LAST 30 MINUTES";
    case "2h": return "LAST 2 HOURS";
    case "5h": return "LAST 5 HOURS";
  }
}

/** Short footer/CLI label for a card kind. */
export function shortCardLabel(kind: DashboardCardKind): string {
  switch (kind) {
    case "hour": return "Hour";
    case "day": return "Today";
    case "week": return "Week";
    case "month": return "Month";
    case "15m": return "15m";
    case "30m": return "30m";
    case "2h": return "2h";
    case "5h": return "5h";
  }
}

function panelHeading(
  title: string,
  width: number,
  color: boolean,
  accent: "purple" | "orange" | "cyan" = "purple",
): string {
  const label = truncate(title, Math.max(4, width - 6));
  const plainPrefix = `◆ ${label}`;
  const prefix =
    accent === "orange"
      ? themeOrange(plainPrefix, color, true)
      : accent === "cyan"
        ? themeCyan(plainPrefix, color, true)
        : themePurple(plainPrefix, color, true);
  const ruleLength = Math.max(2, width - lineWidth(plainPrefix) - 1);
  return `${prefix} ${themePurple("─".repeat(ruleLength), color)}`;
}

function providerAccent(name: string, color: boolean, bright = false): (value: string) => string {
  const key = String(name).toLowerCase();
  if (key === "codex") return (value: string) => themeOrange(value, color, bright);
  if (key === "antigravity") return (value: string) => themeCyan(value, color, bright);
  if (key === "pi") return (value: string) => themeGreen(value, color, bright);
  if (key === "deepseek") return (value: string) => themeBlue(value, color, bright);
  if (key === "freebuff") return (value: string) => themeYellow(value, color);
  if (key === "vibe") return (value: string) => themeWhite(value, color, bright);
  return (value: string) => themePurple(value, color, bright);
}

function formatAverageTps(outputTokens: number, elapsedMs: number): string {
  if (!Number.isFinite(outputTokens) || !Number.isFinite(elapsedMs) || outputTokens < 0 || elapsedMs <= 0) {
    return "—";
  }
  const value = outputTokens / (elapsedMs / 1_000);
  return value >= 1_000 ? formatTokenCount(value) : value.toFixed(1);
}

/** Sum durations of trend buckets that actually recorded token usage. */
function activeDurationMs(window: DashboardWindow, now: Date): number {
  const cutoff = Math.min(now.getTime(), window.window.to.getTime());
  const windowStart = window.window.from.getTime();
  let total = 0;
  for (const bucket of window.trends) {
    if (bucket.totals.recorded_total <= 0) continue;
    if (bucket.from === undefined || bucket.to === undefined) continue;
    const from = Math.max(windowStart, new Date(bucket.from).getTime());
    const to = Math.min(cutoff, new Date(bucket.to).getTime());
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) total += to - from;
  }
  return total;
}

function cardLines(
  kind: DashboardCardKind,
  window: DashboardWindow,
  width: number,
  color: boolean,
  selected: boolean,
  now: Date,
): string[] {
  const inner = Math.max(1, width - 2);
  const borderColor = selected ? ANSI.orange : ANSI.purpleDeep;
  const totalLabel = inner < 15 ? "Total" : "Recorded";
  // Unmeasured derived ranges show n/a, never a zero that reads as measured.
  // Otherwise the card shows the exact count ("1,132,234,235"), with a
  // "T" suffix when it fits and a compact fallback ("1.1B") on cards too
  // narrow for the full number — padding never truncates, so an overflowing
  // value would break the card border.
  let totalValue: string;
  if (window.unmeasured === true) {
    totalValue = "n/a";
  } else {
    const exact = formatExactTokenCount(window.totals.recorded_total);
    if (lineWidth(`${totalLabel}  ${exact} T`) <= inner) {
      totalValue = `${exact} T`;
    } else if (lineWidth(`${totalLabel}  ${exact}`) <= inner) {
      totalValue = exact;
    } else {
      totalValue = formatTokenCount(window.totals.recorded_total);
    }
  }
  const total = `${themePurple(totalLabel, color, true)}  ${themeOrange(totalValue, color, true)}`;
  const first = pad(total, inner);
  const rawComponents = window.unmeasured === true
    ? "No sub-range data recorded."
    : formatTokenBreakdown(window.totals);
  // Preserve the 4-space gaps ("    ") — truncate() would collapse them via safeLabel.
  // Fall back to compact ("IN x OUT y C z") when the 4-space layout doesn't fit.
  let displayComponents = rawComponents;
  if (lineWidth(rawComponents) > inner) {
    const compact = rawComponents.replace("CACHE ", "C ").replaceAll("    ", " ");
    displayComponents = lineWidth(compact) <= inner ? compact : truncateExact(compact, inner);
  }
  const title = `${selected ? "▶" : "·"} ${cardTitle(kind)}`;
  const frame = (value: string): string => `│${pad(value, inner)}│`;
  const costLabel = inner < 15 ? "Cost" : "E. Cost";
  const costValue = formatCost(window.cost);
  const cacheRatio = formatCacheRatio(window.totals);
  // Keep the cache ratio after the cost without overflowing the card border.
  const costParts = [
    `${themePurple(costLabel, color, true)}  ${themeCost(costValue, color)} · ${themePurple("CCH", color, true)} ${themeCache(cacheRatio, color)}`,
    `${themeCost(costValue, color)} · ${themePurple("CCH", color, true)} ${themeCache(cacheRatio, color)}`,
    `${themeCost(costValue, color)} ${themeCache(cacheRatio, color)}`,
  ];
  const costLine = costParts.find((line) => lineWidth(line) <= inner) ?? truncateExact(costParts.at(-1)!, inner);
  const elapsedMs = Math.max(0, Math.min(now.getTime(), window.window.to.getTime()) - window.window.from.getTime());
  const activeMs = activeDurationMs(window, now);
  const averageTps = window.unmeasured === true
    ? "n/a"
    : formatAverageTps(window.totals.output + window.totals.reasoning, activeMs > 0 ? activeMs : elapsedMs);
  const tpsValue = averageTps === "n/a" || averageTps === "—" ? averageTps : `${averageTps} tok/s`;
  const tpsParts = [
    `${themePurple("Avg TPS", color, true)}  ${themeCyan(tpsValue, color)}`,
    `${themePurple("TPS", color, true)} ${themeCyan(tpsValue, color)}`,
    `${themePurple("TPS", color, true)} ${themeCyan(averageTps, color)}`,
  ];
  const tpsLine = tpsParts.find((line) => lineWidth(line) <= inner) ?? truncateExact(tpsParts.at(-1)!, inner);
  const lines = [
    paint(border(width, "╭", "─", "╮"), borderColor, color),
    frame(emphasis(themeWhite(truncate(title, inner), color, true), color)),
    frame(first),
    frame(colorizeBreakdown(truncateExact(displayComponents, inner), color, true)),
    frame(pad(costLine, inner)),
    frame(pad(tpsLine, inner)),
    paint(border(width, "╰", "─", "╯"), borderColor, color),
  ];
  return lines;
}

function composeCards(cards: string[][], gap = 2): string[] {
  const maxLines = Math.max(...cards.map((card) => card.length), 0);
  const widths = cards.map((card) => lineWidth(card[0] ?? ""));
  return Array.from({ length: maxLines }, (_, row) =>
    cards.map((card, index) => pad(card[row] ?? "", widths[index])).join(" ".repeat(gap)).trimEnd(),
  );
}

const HEADER_LINES = 2;
const CARD_LINES = 7;
const CARD_GAP = 2;
/** Comfortable card width; layouts keep cards at/above this while possible. */
const CARD_MIN_WIDTH = 27;
/**
 * Cards shrink to this before columns are dropped. Content in cardLines
 * adapts with short labels below inner width 15, so a card this narrow is
 * still readable.
 */
const CARD_COMPACT_MIN_WIDTH = 14;

/**
 * Top-card grid shared by the renderer and the mouse hit regions so clicks
 * never drift from what is drawn. Columns are kept while cards can shrink:
 * first cards narrow down to CARD_COMPACT_MIN_WIDTH, only then a column is
 * dropped. Four cards go 4 → 2 → 1 columns; six cards go 3 → 2 → 1. Content
 * reflows inside the card (short labels, compact numbers) so narrow cards
 * stay readable.
 */
function fitColumns(contentWidth: number, columns: number, minWidth: number): { columns: number; cardWidth: number } | null {
  if (contentWidth >= columns * minWidth + CARD_GAP * (columns - 1)) {
    return { columns, cardWidth: Math.floor((contentWidth - CARD_GAP * (columns - 1)) / columns) };
  }
  return null;
}

function cardGridColumns(contentWidth: number, count: number): { columns: number; cardWidth: number } {
  const maxColumns = count > 4 ? 3 : 4;
  // Only even row candidates: 4 (or 3) columns of full rows, then pairs.
  const candidates = maxColumns === 4 ? [4, 2] : [3, 2];
  for (const minWidth of [CARD_MIN_WIDTH, CARD_COMPACT_MIN_WIDTH]) {
    for (const columns of candidates) {
      const fit = fitColumns(contentWidth, columns, minWidth);
      if (fit) return fit;
    }
  }
  return { columns: 1, cardWidth: Math.max(12, Math.min(CARD_MIN_WIDTH, contentWidth - 2)) };
}

export interface CardHitRegion {
  readonly kind: DashboardCardKind;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

export function getCardHitRegions(
  width: number,
  kinds: ReadonlyArray<DashboardCardKind> = [...DEFAULT_VISIBLE_CARDS],
): ReadonlyArray<CardHitRegion> {
  const clamped = Math.max(20, width);
  const contentWidth = Math.max(1, clamped - APP_PADDING * 2);
  const headerHeight = HEADER_LINES;
  const { columns, cardWidth } = cardGridColumns(contentWidth, kinds.length);
  if (columns > 1) {
    const yGap = 0; // stacked rows touch — no blank separator (see renderDashboard)
    return kinds.map((kind, idx) => {
      const column = idx % columns;
      const row = Math.floor(idx / columns);
      const x1 = APP_PADDING + column * (cardWidth + CARD_GAP) + 1;
      const y1 = headerHeight + 1 + row * (CARD_LINES + yGap);
      return { kind, x1, y1, x2: x1 + cardWidth - 1, y2: y1 + CARD_LINES - 1 };
    });
  }
  const stackedCardWidth = Math.max(12, Math.min(CARD_MIN_WIDTH, contentWidth - 2));
  const yGap = 0; // stacked cards touch — no blank separator (see renderDashboard)
  return kinds.map((kind, idx) => {
    const y1 = headerHeight + 1 + idx * (CARD_LINES + yGap);
    const y2 = y1 + CARD_LINES - 1;
    const x1 = APP_PADDING + 1;
    const x2 = x1 + stackedCardWidth - 1;
    return { kind, x1, y1, x2, y2 };
  });
}

function renderHeader(color: boolean, width: number): string[] {
  const identity = width < 28
    ? `${themeOrange("◈", color, true)} ${emphasis(themePurple("OC2", color, true), color)} ${themePurple("// TOKENS", color)}`
    : `${themeOrange("◈", color, true)} ${emphasis(themePurple("OC2TOKEN", color, true), color)}  ${themePurple("// USAGE CONSOLE", color)}`;
  // No trailing blank line: the top cards start directly under the rule to
  // keep vertical spacing tight (HEADER_LINES must match this length).
  return [
    identity,
    themePurple("─".repeat(width), color),
  ];
}

/**
 * Single canonical TTY status footer. Uses the shared formatStatusFooter
 * helper (`Status: <STATE · sessions…>` once) — do not duplicate the coverage
 * string as `Status: X · Coverage: X`. Colored by coverageState, centered
 * horizontally inside a box. Truncated to preserve redraw geometry.
 */
function renderStatusBox(
  snapshot: ReturnType<typeof normalizeDashboardSnapshot>,
  color: boolean,
  width: number,
): string[] {
  const state = coverageState(snapshot.coverage, snapshot.stale);
  const maxContent = Math.max(1, width - 4);
  const plain = truncate(formatStatusFooter(snapshot.coverage, snapshot.stale), maxContent);
  const contentLen = [...plain].length;
  const boxWidth = Math.min(width, contentLen + 4);
  const leftPad = Math.max(0, Math.floor((width - boxWidth) / 2));
  const prefix = " ".repeat(leftPad);
  const colored = statusColor(plain, state, color);
  return [
    prefix + paint(border(boxWidth, "╭", "─", "╮"), ANSI.purpleDeep, color),
    prefix + paint("│", ANSI.purpleDeep, color) + ` ${colored} ` + paint("│", ANSI.purpleDeep, color),
    prefix + paint(border(boxWidth, "╰", "─", "╯"), ANSI.purpleDeep, color),
  ];
}

/**
 * Resolve the display data for any visible card: collected windows come from
 * the snapshot, derived sub-windows from the normalized derivation.
 */
export function cardWindow(
  snapshot: ReturnType<typeof normalizeDashboardSnapshot>,
  kind: DashboardCardKind,
): DashboardWindow {
  return isDerivedCardKind(kind) ? snapshot.derived[kind] : snapshot.windows[kind];
}

// Canonical 5-column face shared by every block TPS size. The 3-row variant
// is stretched from this same 5x5 bitmap, so both sizes keep the same digit
// shapes and width.
const LIVE_TPS_GLYPHS_5: Readonly<Record<string, readonly string[]>> = {
  "0": ["11111", "10001", "10001", "10001", "11111"],
  "1": ["00100", "01100", "00100", "00100", "01110"],
  "2": ["11111", "00001", "11111", "10000", "11111"],
  "3": ["11111", "00001", "11111", "00001", "11111"],
  "4": ["10001", "10001", "11111", "00001", "00001"],
  "5": ["11111", "10000", "11111", "00001", "11111"],
  "6": ["11111", "10000", "11111", "10001", "11111"],
  "7": ["11111", "00001", "00001", "00001", "00001"],
  "8": ["11111", "10001", "11111", "10001", "11111"],
  "9": ["11111", "10001", "11111", "00001", "11111"],
  ".": ["00000", "00000", "00000", "00000", "00100"],
  " ": ["00000", "00000", "00000", "00000", "00000"],
};

function stretchGlyph(rows: readonly string[]): readonly string[] {
  return [rows[0]!, rows[1]!, rows[2]!, rows[3]!, rows[3]!, rows[4]!];
}

function mapGlyphs(
  transform: (rows: readonly string[]) => readonly string[],
): Readonly<Record<string, readonly string[]>> {
  return Object.fromEntries(
    Object.entries(LIVE_TPS_GLYPHS_5).map(([character, rows]) => [character, transform(rows)]),
  );
}

const LIVE_TPS_GLYPHS_3 = mapGlyphs(stretchGlyph);

// Smaller 3x4 face for the active session count: two half-block rows beside
// the 3-row (or 5-row) TPS digits, so it reads as the same family at a glance.
const LIVE_TPS_SMALL_GLYPHS: Readonly<Record<string, readonly string[]>> = {
  "0": ["111", "101", "101", "111"],
  "1": ["010", "110", "010", "011"],
  "2": ["111", "001", "111", "100"],
  "3": ["111", "001", "111", "001"],
  "4": ["101", "101", "111", "001"],
  "5": ["111", "100", "111", "001"],
  "6": ["111", "100", "111", "101"],
  "7": ["111", "001", "001", "001"],
  "8": ["111", "101", "111", "101"],
  "9": ["111", "101", "111", "001"],
};

function smallCountRows(count: number): readonly [string, string] {
  const characters = [...String(count)];
  return [
    characters.map((character) => halfBlockRow(LIVE_TPS_SMALL_GLYPHS, character, 0)).join(" "),
    characters.map((character) => halfBlockRow(LIVE_TPS_SMALL_GLYPHS, character, 1)).join(" "),
  ];
}

function halfBlockRow(
  glyphs: Readonly<Record<string, readonly string[]>>,
  character: string,
  row: number,
): string {
  const glyph = glyphs[character];
  if (glyph === undefined) return "";
  let result = "";
  for (let column = 0; column < (glyph[0]?.length ?? 0); column += 1) {
    const top = glyph[row * 2]?.[column] === "1";
    const bottom = glyph[row * 2 + 1]?.[column] === "1";
    result += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
  }
  return result;
}

function fullBlockRow(character: string, row: number): string {
  const glyph = LIVE_TPS_GLYPHS_5[character];
  if (glyph === undefined) return "     ";
  return [...(glyph[row] ?? "00000")].map((cell) => (cell === "1" ? "█" : " ")).join("");
}

function centerText(value: string, width: number): string {
  const visible = lineWidth(value);
  if (visible >= width) return truncateVisible(value, width);
  return " ".repeat(Math.floor((width - visible) / 2)) + value;
}

function padRows(rows: ReadonlyArray<string>, count: number): string[] {
  const top = Math.max(0, Math.floor((count - rows.length) / 2));
  return Array.from({ length: count }, (_, index) => rows[index - top] ?? "");
}

function blockMeter(
  value: string,
  label: string,
  rows: 3 | 5,
  color: boolean,
  width: number,
  rateColor: string,
  active: boolean,
  smallCount?: { readonly caption: string; readonly rows: readonly [string, string] },
): string[] | undefined {
  const digitRows = Array.from({ length: rows }, (_, row) =>
    [...value]
      .map((character) => {
        if (rows === 3) return halfBlockRow(LIVE_TPS_GLYPHS_3, character, row);
        return fullBlockRow(character, row);
      })
      .join(" "),
  );
  const labelText = smallCount === undefined ? label : `${smallCount.caption}${smallCount.rows[0]} ACTIVE`;
  const combinedWidth = lineWidth(digitRows[0]!) + 2 + [...labelText].length;
  if (width < 40 || combinedWidth > width) return undefined;
  const labelColored = active ? themePurple(labelText, color) : paint(labelText, ANSI.purpleDim, color);
  const prefix = " ".repeat(Math.max(0, Math.floor((width - combinedWidth) / 2)));
  const middle = Math.floor(rows / 2);
  return digitRows.map(
    (row, index) =>
      prefix +
      paint(row, rateColor, color) +
      (index === middle
        ? "  " + labelColored
        : index === middle + 1 && smallCount !== undefined
          ? " ".repeat(2 + [...smallCount.caption].length) + themePurple(smallCount.rows[1], color)
          : ""),
  );
}

const XTERM_CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

/** Quantize an RGB triple to the nearest xterm-256 cube or grayscale entry. */
function nearestXterm256(red: number, green: number, blue: number): number {
  const clampChannel = (value: number): number => Math.max(0, Math.min(255, value));
  const r = clampChannel(red);
  const g = clampChannel(green);
  const b = clampChannel(blue);
  const nearestLevel = (value: number): number => {
    let best = 0;
    let bestDistance = Infinity;
    for (let index = 0; index < XTERM_CUBE_LEVELS.length; index += 1) {
      const distance = Math.abs(value - XTERM_CUBE_LEVELS[index]!);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = index;
      }
    }
    return best;
  };
  const rIndex = nearestLevel(r);
  const gIndex = nearestLevel(g);
  const bIndex = nearestLevel(b);
  const cubeDistance =
    (r - XTERM_CUBE_LEVELS[rIndex]!) ** 2 +
    (g - XTERM_CUBE_LEVELS[gIndex]!) ** 2 +
    (b - XTERM_CUBE_LEVELS[bIndex]!) ** 2;
  let grayIndex = 0;
  let grayDistance = Infinity;
  for (let index = 0; index < 24; index += 1) {
    const gray = 8 + index * 10;
    const distance = (r - gray) ** 2 + (g - gray) ** 2 + (b - gray) ** 2;
    if (distance < grayDistance) {
      grayDistance = distance;
      grayIndex = index;
    }
  }
  if (grayDistance < cubeDistance) return 232 + grayIndex;
  return 16 + rIndex * 36 + gIndex * 6 + bIndex;
}

/**
 * Continuous 0..2 rate color: red (0) -> orange (1) -> green (2), emitted as
 * the canonical ANSI codes at the exact anchors and interpolated 256-color
 * codes in between.
 */
function smoothRateColor(level: number): string {
  if (level <= 0.001) return ANSI.red;
  if (level >= 1.999) return ANSI.green;
  if (Math.abs(level - 1) <= 0.001) return ANSI.orange;
  let red: number;
  let green: number;
  if (level < 1) {
    const amount = Math.max(0, Math.min(1, level));
    red = 205 + (255 - 205) * amount;
    green = 0 + (135 - 0) * amount;
  } else {
    const amount = Math.max(0, Math.min(1, level - 1));
    red = 255 + (0 - 255) * amount;
    green = 135 + (205 - 135) * amount;
  }
  return `\u001b[38;5;${nearestXterm256(red, green, 0)}m`;
}

/** Discrete threshold color used when no continuous rateLevel is supplied. */
function thresholdRateColor(tps: number, average: number): string {
  if (average > 0) {
    if (tps >= average * 1.25) return ANSI.green;
    if (tps >= average * 0.75) return ANSI.orange;
    return ANSI.red;
  }
  if (tps > 50) return ANSI.green;
  if (tps >= 10) return ANSI.orange;
  return ANSI.red;
}

/**
 * Aggregate live TPS banner shown between the cards and the trend panel.
 * Every state (active, idle, unavailable) renders exactly the requested
 * number of rows, so content below never jumps. Narrow terminals fall back to
 * the compact line padded to the same height.
 */
export function renderLiveTps(live: LiveTpsView, color: boolean, width: number, size: LiveTpsSize = 3): string[] {
  const safeWidth = Math.max(1, width);
  const active = live.available !== false && Number.isFinite(live.tps) && live.tps >= 0.05;
  const tps = active ? live.tps : 0;
  const numeric = active ? tps.toFixed(1) : "0.0";
  // Fixed five-character numeric slot keeps block/compact width stable as the
  // value crosses magnitude boundaries (9.9 -> 10.0) or decays.
  const value = numeric.padStart(5, " ");
  const state = live.available === false ? "n/a" : "idle";
  const caption = "EST. LIVE TPS · ";
  const label = active ? `${caption}${live.activeSessions} ACTIVE` : `${caption}${state}`;
  const average = live.averageTps ?? 0;
  const rateColor = active
    ? live.rateLevel !== undefined && Number.isFinite(live.rateLevel)
      ? smoothRateColor(live.rateLevel)
      : thresholdRateColor(tps, average)
    : ANSI.purpleDim;
  const compact = active
    ? `EST. LIVE TPS ${value} · ${live.activeSessions} ACTIVE`
    : `EST. LIVE TPS ${value} · ${state}`;

  if (size === 1) return [centerText(paint(compact, rateColor, color), safeWidth)];

  const smallCount = active
    ? { caption, rows: smallCountRows(live.activeSessions) }
    : undefined;
  const block = blockMeter(value, label, size, color, safeWidth, rateColor, active, smallCount);
  if (block !== undefined) return block;
  return padRows([centerText(paint(compact, rateColor, color), safeWidth)], size);
}

function graphTimeLabel(date: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function renderTrend(
  snapshot: ReturnType<typeof normalizeDashboardSnapshot>,
  selected: DashboardCardKind,
  color: boolean,
  width: number,
  now: Date,
): string[] {
  let trend = cardWindow(snapshot, selected).trends;
  const title = `Trend · ${cardTitle(selected).toLowerCase()}`;
  if (trend.length === 0) return [panelHeading(title, width, color), truncate("  No trend data recorded.", width)];

  const max = Math.max(...trend.map((bucket) => bucket.totals.recorded_total), 0);
  if (max === 0) return [panelHeading(title, width, color), truncate("  No trend data recorded.", width)];

  // The day graph starts at the first token use, not midnight, so sleep time
  // does not consume the left half of the chart. It ends at the current time.
  if (selected === "day") {
    const firstUsage = trend.findIndex((bucket) => bucket.totals.recorded_total > 0);
    if (firstUsage > 0) trend = trend.slice(firstUsage);
    const cut = trend.filter((bucket) => {
      if (bucket.from === undefined) return true;
      const from = new Date(bucket.from).getTime();
      return !Number.isFinite(from) || from <= now.getTime();
    });
    if (cut.length > 0) trend = cut;
    const last = trend.at(-1);
    if (last !== undefined) {
      const timezone = snapshot.windows.day.window.timezone;
      trend = [...trend.slice(0, -1), { ...last, label: graphTimeLabel(now, timezone) }];
    }
  }

  const levels = 8;
  // Y axis: each row is labeled with its threshold value, zero on the axis
  // rule. Labels use the compact count so the axis stays narrow.
  const levelLabels = Array.from({ length: levels }, (_, row) =>
    formatTokenCount((max * (levels - row)) / levels),
  );
  const axisWidth = Math.max(...levelLabels.map((label) => [...label].length));
  const axis = (label: string): string =>
    `  ${themePurple(label.padStart(axisWidth), color)} ${themePurple("│", color)}`;
  const graphWidth = Math.max(8, width - 4 - axisWidth - 1);
  const points =
    trend.length <= graphWidth
      ? Array.from({ length: graphWidth }, (_, index) => {
          const sourceIndex = Math.floor(index * trend.length / graphWidth);
          const bucket = trend[sourceIndex]!;
          return { label: bucket.label, totals: bucket.totals };
        })
      : Array.from({ length: graphWidth }, (_, index) => {
          const start = Math.floor(index * trend.length / graphWidth);
          const end = Math.max(start + 1, Math.floor((index + 1) * trend.length / graphWidth));
          return {
            label: trend[start]?.label ?? "",
            totals: trend.slice(start, end).reduce(sumTrendTotals, zeroTotals()),
          };
        });
  return [
    panelHeading(title, width, color),
    ...Array.from({ length: levels }, (_, row) => {
      const level = levels - row;
      const cells = points.map((point) => {
        const filled = point.totals.recorded_total > 0 && point.totals.recorded_total / max >= level / levels;
        return filled ? themeOrange("█", color, true) : themePurple("·", color);
      }).join("");
      return `${axis(levelLabels[row]!)}${cells}`;
    }),
    `${axis("0")}${themePurple("─".repeat(graphWidth), color)}`,
    `  ${" ".repeat(axisWidth)} ${themePurple(graphLabels(points, graphWidth), color)}`,
  ];
}

function zeroTotals(): UsageTotals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, recorded_total: 0 };
}

function sumTrendTotals(left: UsageTotals, right: { readonly totals: UsageTotals }): UsageTotals {
  return {
    input: left.input + right.totals.input,
    output: left.output + right.totals.output,
    reasoning: left.reasoning + right.totals.reasoning,
    cacheRead: left.cacheRead + right.totals.cacheRead,
    cacheWrite: left.cacheWrite + right.totals.cacheWrite,
    recorded_total: left.recorded_total + right.totals.recorded_total,
  };
}

function graphLabels(
  points: ReadonlyArray<{ readonly label: string }>,
  width: number,
): string {
  if (points.length === 0) return "";
  const labelWidth = Math.max(3, Math.min(7, Math.floor(width / 3)));
  const labels = points.length < 12
    ? [{ index: 0, value: points[0]?.label ?? "" }, { index: points.length - 1, value: points.at(-1)?.label ?? "" }]
    : [
        { index: 0, value: points[0]?.label ?? "" },
        { index: Math.floor(points.length / 2), value: points[Math.floor(points.length / 2)]?.label ?? "" },
        { index: points.length - 1, value: points.at(-1)?.label ?? "" },
      ];
  const characters = Array.from({ length: width }, () => " ");
  for (const entry of labels) {
    const value = truncate(entry.value, labelWidth);
    const position = entry.index === points.length - 1
      ? Math.max(0, width - value.length)
      : Math.min(width - value.length, Math.round(entry.index / Math.max(1, points.length - 1) * (width - value.length)));
    for (const [offset, character] of [...value].entries()) {
      if (position + offset < characters.length) characters[position + offset] = character;
    }
  }
  return characters.join("").trimEnd();
}

interface BreakdownColumnWidths {
  readonly recorded: number;
  readonly input: number;
  readonly output: number;
  readonly cache: number;
  readonly cachePct: number;
  readonly cost: number;
}

function breakdownColumnWidths(values: ReadonlyArray<BreakdownTotal>): BreakdownColumnWidths {
  const recorded = values.map((item) => formatTokenCount(item.totals.recorded_total));
  const input = values.map((item) => formatTokenCount(item.totals.input));
  const output = values.map((item) => formatTokenCount(item.totals.output + item.totals.reasoning));
  const cache = values.map((item) => formatTokenCount(item.totals.cacheRead + item.totals.cacheWrite));
  const cachePct = values.map((item) => formatCacheRatio(item.totals));
  const cost = values.map((item) => formatCost(item.cost));
  return {
    recorded: Math.max("RECORDED".length, ...recorded.map((value) => [...value].length)),
    input: Math.max("In".length, ...input.map((value) => [...value].length)),
    output: Math.max("Out".length, ...output.map((value) => [...value].length)),
    cache: Math.max("Cache".length, ...cache.map((value) => [...value].length)),
    cachePct: Math.max("Cache%".length, ...cachePct.map((value) => [...value].length)),
    cost: Math.max("Cost".length, ...cost.map((value) => [...value].length)),
  };
}

/** Rows shown before a breakdown table collapses. Fixed by design. */
export const COLLAPSE_THRESHOLD = 3;

function renderBreakdown(
  title: string,
  values: ReadonlyArray<BreakdownTotal>,
  color: boolean,
  width: number,
  accent: "purple" | "orange" | "cyan",
  columnWidths: BreakdownColumnWidths,
  collapsed = false,
  focused = false,
): string[] {
  // Token columns intentionally merge sub-components for TTY width:
  // Out = output + reasoning, Cache = cacheRead + cacheWrite (same as
  // formatTokenBreakdown and the table view). Raw splits remain available in
  // stable JSON (UsageTotals keeps all five components separately).
  // Row cap is DASHBOARD_ROW_CAP (12) for TTY height; the piped table uses
  // TABLE_ROW_CAP (20) for logs. Different caps are intentional — dashboard
  // prioritizes fitting without scroll, table prioritizes completeness.
  const collapsible = values.length > COLLAPSE_THRESHOLD;
  const isCollapsed = collapsible && collapsed;
  const focusMarker = focused ? "▶ " : "";
  const headingTitle = collapsible
    ? `${focusMarker}${title} ${isCollapsed ? "▸" : "▾"}`
    : focused
      ? `${focusMarker}${title}`
      : title;
  const lines = [panelHeading(headingTitle, width, color, accent)];
  if (values.length === 0) {
    return [...lines, width < 32 ? "  (none)" : "  No breakdown data recorded."];
  }
  const visible = isCollapsed
    ? values.slice(0, COLLAPSE_THRESHOLD)
    : values.slice(0, DASHBOARD_ROW_CAP);
  const isProvider = title.toLowerCase().includes("provider");
  const showTokenDetails = width >= 70;
  const showCost = width >= 32;
  const showCachePct = showCost;
  // Keep the complete numeric block against the right edge of the terminal.
  // The name column gets the remaining space instead of using a fixed 42%
  // width, which previously left all numeric columns beside the names.
  const numericWidth = columnWidths.recorded
    + (showTokenDetails ? columnWidths.input + columnWidths.output + columnWidths.cache : 0)
    + (showCachePct ? columnWidths.cachePct : 0)
    + (showCost ? columnWidths.cost : 0);
  const separatorWidth = showTokenDetails ? 10 : showCost ? 7 : 3;
  const nameWidth = Math.max(1, width - numericWidth - separatorWidth);
  // Table-aligned In/Out/Cache/Cache%/Cost columns: header already shows
  // labels, rows show only numbers. Header uses same column widths so values
  // line up vertically (right-aligned numbers).
  const headerIn = themeIn("In".padStart(columnWidths.input), color);
  const headerOut = themeOut("Out".padStart(columnWidths.output), color);
  const headerCache = themeCache("Cache".padStart(columnWidths.cache), color);
  const headerCachePct = themeCache("Cache%".padStart(columnWidths.cachePct), color);
  const headerCost = themeCost("Cost".padStart(columnWidths.cost), color);
  const details = showTokenDetails
    ? showCost
      ? `  ${headerIn} ${headerOut} ${headerCache} ${headerCachePct}  ${headerCost}`
      : `  ${headerIn} ${headerOut} ${headerCache}`
    : showCost
      ? `  ${headerCachePct}  ${headerCost}`
      : "";
  lines.push(`  ${themePurple("NAME".padEnd(nameWidth), color, true)} ${themeOrange("RECORDED".padStart(columnWidths.recorded), color, true)}${details}`);
  for (const [rowIndex, item] of visible.entries()) {
    const safeProv = item.provider ? safeIdentifier(item.provider) : "";
    const safeNm = safeIdentifier(item.name);
    const rawName = safeProv && safeProv !== safeNm ? `${safeProv}/${safeNm}` : safeNm;
    const safeName = truncate(rawName, nameWidth);
    const countText = formatTokenCount(item.totals.recorded_total).padStart(columnWidths.recorded);
    const inPlain = formatTokenCount(item.totals.input);
    const outPlain = formatTokenCount(item.totals.output + item.totals.reasoning);
    const cachePlain = formatTokenCount(item.totals.cacheRead + item.totals.cacheWrite);
    const cachePctPlain = formatCacheRatio(item.totals);
    const costPlain = formatCost(item.cost);
    const inCol = themeIn(inPlain.padStart(columnWidths.input), color);
    const outCol = themeOut(outPlain.padStart(columnWidths.output), color);
    const cacheCol = themeCache(cachePlain.padStart(columnWidths.cache), color);
    const cachePctCol = themeCache(cachePctPlain.padStart(columnWidths.cachePct), color);
    const costCol = themeCost(costPlain.padStart(columnWidths.cost), color);
    const componentDetails = showTokenDetails
      ? showCost
        ? `  ${inCol} ${outCol} ${cacheCol} ${cachePctCol}  ${costCol}`
        : `  ${inCol} ${outCol} ${cacheCol}`
      : showCost
        ? `  ${cachePctCol}  ${costCol}`
        : "";
    if (isProvider) {
      const accentForRow = providerAccent(item.name, color, true);
      const countColored = accentForRow(countText);
      // Keep provider name in its accent but retain table alignment for token columns.
      const nameColored = accentForRow(safeName.padEnd(nameWidth));
      lines.push(zebraRow(`  ${nameColored} ${countColored}${componentDetails}`, rowIndex % 2 === 1, color));
    } else {
      lines.push(zebraRow(
        `  ${themeWhite(safeName.padEnd(nameWidth), color)} ${themeOrange(countText, color)}${componentDetails}`,
        rowIndex % 2 === 1,
        color,
      ));
    }
  }
  if (isCollapsed) {
    lines.push(`  +${values.length - visible.length} more · click to expand`);
  } else if (values.length > visible.length) {
    lines.push(`  +${values.length - visible.length} more`);
  } else if (collapsible) {
    lines.push(`  click to collapse`);
  }
  return lines;
}

function formatRefreshInterval(seconds: number): string {
  const clamped = Math.max(15, Math.min(7200, Math.floor(seconds)));
  if (clamped % 3600 === 0) {
    const h = clamped / 3600;
    return `${h}h`;
  }
  if (clamped >= 3600) {
    const h = Math.floor(clamped / 3600);
    const m = Math.floor((clamped % 3600) / 60);
    if (m === 0) return `${h}h`;
    return `${h}h ${m}m`;
  }
  if (clamped % 60 === 0) {
    return `${clamped / 60}m`;
  }
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  if (m === 0) return `${s}s`;
  return `${m}m ${s}s`;
}

/** Refresh interval presets (seconds). Shared by the settings panel and mouse clicks. */
export const REFRESH_PRESETS = [15, 30, 60, 120, 300, 600, 900, 3600, 7200] as const;

function renderSettingsPanel(
  settings: NonNullable<DashboardRenderOptions["settings"]>,
  width: number,
  color: boolean,
): string[] {
  function presetIndex(value: number): number {
    const clamped = Math.max(15, Math.min(7200, Math.floor(value)));
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < REFRESH_PRESETS.length; i += 1) {
      const diff = Math.abs(REFRESH_PRESETS[i]! - clamped);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    }
    return best;
  }

  const panelWidth = Math.min(width, Math.min(Math.max(38, width - 4), 58));
  const inner = Math.max(1, panelWidth - 2);
  const leftPad = Math.max(0, Math.floor((width - panelWidth) / 2));
  const padPrefix = " ".repeat(leftPad);
  const providers: readonly string[] = [...ALL_PROVIDER_KINDS];
  const intervalStr = formatRefreshInterval(settings.refreshIntervalSeconds);
  const presetIdx = presetIndex(settings.refreshIntervalSeconds);
  const pct = presetIdx / (REFRESH_PRESETS.length - 1);

  const lines: string[] = [];
  lines.push(padPrefix + paint(border(panelWidth, "╭", "─", "╮"), ANSI.purpleDeep, color));

  // Title
  const titlePlain = "◆ Settings";
  const hintPlain = "· s / esc to close";
  const titleAvail = Math.max(6, inner);
  // Truncate plain parts separately to keep colors
  const hintAvail = Math.max(1, inner - titlePlain.length - 2);
  const titleTrunc = truncate(titlePlain, Math.min(titlePlain.length, inner));
  const hintTrunc = truncate(hintPlain, hintAvail);
  const titleLine = `${themeOrange(titleTrunc, color, true)}  ${themePurple(hintTrunc, color)}`;
  lines.push(padPrefix + `│${pad(titleLine, inner)}│`);
  lines.push(padPrefix + `│${" ".repeat(inner)}│`);

  // Providers heading
  const providersHeading = truncate("Providers  —  space to toggle", inner);
  lines.push(padPrefix + `│${pad(themePurple(providersHeading, color, true), inner)}│`);

  for (let i = 0; i < providers.length; i += 1) {
    const name = providers[i]!;
    const enabled = settings.enabledProviders.includes(name);
    const focused = settings.focusedIndex === i;
    const checkbox = enabled ? "◉" : "○";
    const prefix = focused ? themeOrange("▶ ", color, true) : "  ";
    const checkColored = enabled ? themeOrange(checkbox, color, true) : themePurple(checkbox, color);
    const accent = providerAccent(name, color, true);
    const suffix = focused ? "  ← toggle" : "";
    const suffixLen = focused ? 10 : 0; // "  ← toggle" visible length
    const nameAvail = Math.max(4, inner - 4 - suffixLen);
    const nameTrunc = truncate(name, nameAvail);
    const nameColored = enabled ? accent(nameTrunc) : themePurple(nameTrunc, color);
    const lineContent = `${prefix}${checkColored} ${nameColored}`;
    const full = focused ? `${lineContent}${themeOrange(suffix, color)}` : lineContent;
    lines.push(padPrefix + `│${pad(full, inner)}│`);
  }

  lines.push(padPrefix + `│${" ".repeat(inner)}│`);

  // Display toggles: breakdown tables plus the live TPS banner.
  const tablesHeading = truncate("Display  —  space to toggle", inner);
  lines.push(padPrefix + `│${pad(themePurple(tablesHeading, color, true), inner)}│`);

  const tableRows: ReadonlyArray<{ readonly label: string; readonly shown: boolean; readonly index: number }> = [
    { label: "Providers table", shown: settings.showProvidersTable !== false, index: SETTINGS_ROWS.tables },
    { label: "Projects table", shown: settings.showProjectsTable !== false, index: SETTINGS_ROWS.tables + 1 },
    { label: "Live TPS", shown: settings.showLiveTps !== false, index: SETTINGS_ROWS.tables + 2 },
  ];
  for (const row of tableRows) {
    const focused = settings.focusedIndex === row.index;
    const checkbox = row.shown ? "◉" : "○";
    const prefix = focused ? themeOrange("▶ ", color, true) : "  ";
    const checkColored = row.shown ? themeOrange(checkbox, color, true) : themePurple(checkbox, color);
    const suffix = focused ? "  ← toggle" : "";
    const suffixLen = focused ? 10 : 0; // "  ← toggle" visible length
    const nameAvail = Math.max(4, inner - 4 - suffixLen);
    const nameTrunc = truncate(row.label, nameAvail);
    const nameColored = row.shown ? themeWhite(nameTrunc, color, true) : themePurple(nameTrunc, color);
    const lineContent = `${prefix}${checkColored} ${nameColored}`;
    const full = focused ? `${lineContent}${themeOrange(suffix, color)}` : lineContent;
    lines.push(padPrefix + `│${pad(full, inner)}│`);
  }

  const sizeFocused = settings.focusedIndex === SETTINGS_ROWS.liveTpsSize;
  const sizeValue = settings.liveTpsSize ?? 3;
  const sizePrefix = sizeFocused ? themeOrange("▶ ", color, true) : "  ";
  const sizeSuffix = sizeFocused ? "  ← cycle" : "";
  const sizeAvail = Math.max(4, inner - 4 - (sizeFocused ? 10 : 0));
  const sizeLabel = `TPS size: ${sizeValue} line${sizeValue === 1 ? "" : "s"}`;
  const sizeContent = `${sizePrefix}${themeWhite(truncate(sizeLabel, sizeAvail), color, true)}`;
  lines.push(
    padPrefix + `│${pad(sizeFocused ? `${sizeContent}${themeOrange(sizeSuffix, color)}` : sizeContent, inner)}│`,
  );

  const rateFocused = settings.focusedIndex === SETTINGS_ROWS.liveTpsRate;
  const rateValue = normalizeLiveTpsRate(settings.liveTpsRate);
  const ratePrefix = rateFocused ? themeOrange("▶ ", color, true) : "  ";
  const rateSuffix = rateFocused ? "  ← cycle" : "";
  const rateAvail = Math.max(4, inner - 4 - (rateFocused ? 10 : 0));
  const rateLabel = rateValue === "smooth" ? "TPS rate: smooth" : `TPS rate: ${rateValue[0]}/s`;
  const rateContent = `${ratePrefix}${themeWhite(truncate(rateLabel, rateAvail), color, true)}`;
  lines.push(
    padPrefix + `│${pad(rateFocused ? `${rateContent}${themeOrange(rateSuffix, color)}` : rateContent, inner)}│`,
  );

  lines.push(padPrefix + `│${" ".repeat(inner)}│`);

  // Top cards heading (one row per card slot, then the shown-count toggle)
  const cardsHeading = truncate("Cards  —  space to cycle", inner);
  lines.push(padPrefix + `│${pad(themePurple(cardsHeading, color, true), inner)}│`);

  const visible = normalizeVisibleCards(settings.visibleCards);
  // All six slot rows always render so focus indices never shift. The wide
  // layout is fixed (30m first, Month last) and its slots do not cycle; in
  // 4-card mode the extra slots preview the remembered wide set, dimmed.
  const sixMode = visible.length > 4;
  const wide = sixMode ? visible : normalizeVisibleCards(settings.inactiveCards ?? DEFAULT_WIDE_CARDS, 6);
  for (let slot = 0; slot < 6; slot += 1) {
    const kind = !sixMode && slot < visible.length ? visible[slot]! : wide[slot]!;
    const active = sixMode || slot < visible.length;
    const cyclable = active && !sixMode;
    const focused = settings.focusedIndex === SETTINGS_ROWS.cards + slot;
    const prefix = focused ? themeOrange("▶ ", color, true) : "  ";
    const suffix = focused && cyclable ? "  ← cycle" : "";
    const suffixLen = suffix.length > 0 ? 10 : 0; // "  ← cycle" visible length
    const nameAvail = Math.max(4, inner - 4 - suffixLen);
    const label = `Card ${slot + 1}: ${shortCardLabel(kind)}`;
    const nameTrunc = truncate(label, nameAvail);
    const nameColored = active ? themeWhite(nameTrunc, color, true) : themePurple(nameTrunc, color);
    const lineContent = `${prefix}${nameColored}`;
    const full = suffix.length > 0 ? `${lineContent}${themeOrange(suffix, color)}` : lineContent;
    lines.push(padPrefix + `│${pad(full, inner)}│`);
  }

  // Shown-count toggle (four or six cards)
  const countFocused = settings.focusedIndex === SETTINGS_ROWS.cardCount;
  const countPrefix = countFocused ? themeOrange("▶ ", color, true) : "  ";
  const countSuffix = countFocused ? "  ← toggle" : "";
  const countSuffixLen = countFocused ? 10 : 0; // "  ← toggle" visible length
  const countAvail = Math.max(4, inner - 4 - countSuffixLen);
  const countLabel = `Cards shown: ${visible.length}`;
  const countTrunc = truncate(countLabel, countAvail);
  const countColored = themeWhite(countTrunc, color, true);
  const countContent = `${countPrefix}${countColored}`;
  const countFull = countFocused ? `${countContent}${themeOrange(countSuffix, color)}` : countContent;
  lines.push(padPrefix + `│${pad(countFull, inner)}│`);

  lines.push(padPrefix + `│${" ".repeat(inner)}│`);

  // Refresh interval heading with value
  const intervalFocused = settings.focusedIndex === SETTINGS_ROWS.refresh;
  const intervalHeadingPlain = "Refresh interval";
  const headingAvail = Math.max(6, inner - intervalStr.length - 5 - (intervalFocused ? 2 : 0));
  const headingTrunc = truncate(intervalHeadingPlain, headingAvail);
  const headingColored = intervalFocused
    ? themeOrange(`▶ ${headingTrunc}`, color, true)
    : themePurple(headingTrunc, color, true);
  const headingWithValue = `${headingColored} ${themePurple("·", color)} ${themeOrange(intervalStr, color, true)}`;
  lines.push(padPrefix + `│${pad(headingWithValue, inner)}│`);

  // Slider track
  const leftLabel = "15s";
  const rightLabel = "2h";
  const trackAvail = Math.max(8, inner - leftLabel.length - rightLabel.length - 6);
  const trackLen = Math.max(8, Math.min(26, trackAvail));
  const handlePos = Math.round(pct * (trackLen - 1));
  const ticks = new Set<number>();
  for (let i = 0; i < REFRESH_PRESETS.length; i += 1) {
    ticks.add(Math.round((i / (REFRESH_PRESETS.length - 1)) * (trackLen - 1)));
  }
  const trackChars: string[] = Array.from({ length: trackLen }, (_, idx) => {
    if (idx === handlePos) return "●";
    if (ticks.has(idx)) return "·";
    return "─";
  });
  const trackStr = trackChars
    .map((ch, idx) => {
      if (idx === handlePos) return intervalFocused ? themeOrange(ch, color, true) : themePurple(ch, color, true);
      if (ch === "·") return themePurple(ch, color);
      if (idx < handlePos) return themeOrange(ch, color);
      return themePurple(ch, color);
    })
    .join("");
  const sliderCore = `${themePurple(leftLabel, color)} ${trackStr} ${themePurple(rightLabel, color)}`;
  // Center slider within inner
  const sliderVisibleLen = leftLabel.length + 1 + trackLen + 1 + rightLabel.length;
  const sliderLeftPad = Math.max(1, Math.floor((inner - sliderVisibleLen) / 2));
  const sliderLine = `${" ".repeat(sliderLeftPad)}${sliderCore}`;
  lines.push(padPrefix + `│${pad(sliderLine, inner)}│`);

  // Preset scale / hint
  if (inner >= 44) {
    const presetLabels = REFRESH_PRESETS.map((v) => formatRefreshInterval(v));
    const scale = presetLabels
      .map((label, idx) => (idx === presetIdx ? themeOrange(label, color, true) : themePurple(label, color)))
      .join(themePurple(" · ", color));
    const scaleTrunc = truncate(scale, inner);
    // If truncated, scale may have stripped colors; re-apply? Keep simple: truncate plain then recolor? But scale already colored; truncate will strip.
    // Instead build plain scale and compare: if scale visible length > inner, fall back to compact hint.
    const plainScaleLen = presetLabels.join(" · ").length;
    if (plainScaleLen + 2 <= inner) {
      lines.push(padPrefix + `│${pad(`  ${scale}`, inner)}│`);
    } else {
      // Fallback compact: show current value centered
      const valLine = themeOrange(intervalStr, color, true);
      const padVal = Math.max(0, Math.floor((inner - intervalStr.length) / 2));
      lines.push(padPrefix + `│${pad(`${" ".repeat(padVal)}${valLine}`, inner)}│`);
    }
  } else {
    const compact = intervalFocused ? "← → to adjust" : "← 15s  ·  2h →";
    const hint = intervalFocused ? themeOrange(compact, color, true) : themePurple(compact, color);
    const hintPad = Math.max(0, Math.floor((inner - stripAnsi(compact).length) / 2));
    lines.push(padPrefix + `│${pad(`${" ".repeat(hintPad)}${hint}`, inner)}│`);
  }

  lines.push(padPrefix + `│${" ".repeat(inner)}│`);
  const navHint = "↑↓ navigate  •  space toggle  •  ←→ adjust";
  const closeHint = "s / esc close  •  r refresh";
  lines.push(padPrefix + `│${pad(themePurple(truncate(navHint, inner), color), inner)}│`);
  lines.push(padPrefix + `│${pad(themePurple(truncate(closeHint, inner), color), inner)}│`);
  lines.push(padPrefix + paint(border(panelWidth, "╰", "─", "╯"), ANSI.purpleDeep, color));
  return lines;
}

function renderProjectsPanel(
  snapshot: ReturnType<typeof normalizeDashboardSnapshot>,
  selected: DashboardCardKind,
  width: number,
  color: boolean,
  visible: ReadonlyArray<DashboardCardKind> = [...DEFAULT_VISIBLE_CARDS],
): string[] {
  const selectedData = cardWindow(snapshot, selected);
  const windowProjects = selectedData.projects ?? [];
  const globalProjects = snapshot.projects;
  const projects = windowProjects.length > 0 ? windowProjects : globalProjects;
  const panelWidth = Math.min(width, Math.min(Math.max(42, width - 6), 76));
  const inner = Math.max(1, panelWidth - 2);
  const leftPad = Math.max(0, Math.floor((width - panelWidth) / 2));
  const padPrefix = " ".repeat(leftPad);
  const titleKind = cardTitle(selected).toLowerCase().replace(/\b\w/g, (ch) => ch.toUpperCase());
  const totalForWindow = selectedData.totals.recorded_total ?? 0;

  const lines: string[] = [];
  lines.push(padPrefix + paint(border(panelWidth, "╭", "─", "╮"), ANSI.purpleDeep, color));
  const titlePlain = `◆ Projects · ${titleKind}`;
  const hintPlain = "· p / esc to close";
  const titleAvail = Math.max(8, inner - hintPlain.length - 1);
  const titleTrunc = truncate(titlePlain, titleAvail);
  const hintTrunc = truncate(hintPlain, Math.max(1, inner - titleTrunc.length - 1));
  const titleLine = `${themeOrange(titleTrunc, color, true)} ${themePurple(hintTrunc, color)}`;
  lines.push(padPrefix + `│${pad(titleLine, inner)}│`);
  lines.push(padPrefix + `│${" ".repeat(inner)}│`);

  if (projects.length === 0) {
    const emptyMsg = truncate("No project data recorded for this period.", inner - 2);
    lines.push(padPrefix + `│${pad(`  ${themePurple(emptyMsg, color)}`, inner)}│`);
    lines.push(padPrefix + `│${pad(themePurple(truncate("Projects are derived from session directories.", inner - 2), color), inner)}│`);
    lines.push(padPrefix + `│${" ".repeat(inner)}│`);
    lines.push(padPrefix + `│${pad(themePurple(truncate("Tip: run a session in a project folder and refresh.", inner), color), inner)}│`);
  } else {
    const visible = projects.slice(0, 10);
    const showCost = inner >= 50;
    let costWidth = 0;
    let headerCost = "";
    if (showCost) {
      const costStrs = visible.map((entry) => formatCost(entry.cost));
      const winCostStr = formatCost(cardWindow(snapshot, selected)?.cost);
      const allCostStrs = [...costStrs, winCostStr];
      costWidth = Math.max("Cost".length, ...allCostStrs.map((s) => [...s].length));
      headerCost = themeCost("Cost".padStart(costWidth), color);
    }
    // Header row
    const nameWidth = Math.max(12, Math.min(36, Math.floor(inner * 0.52)));
    const headerName = themePurple("PROJECT".padEnd(nameWidth), color, true);
    const headerRecorded = themeOrange("RECORDED".padStart(9), color, true);
    const headerPct = themePurple("%".padStart(4), color);
    const header = showCost
      ? `  ${headerName} ${headerRecorded} ${headerPct} ${headerCost}`
      : `  ${headerName} ${headerRecorded} ${headerPct}`;
    lines.push(padPrefix + `│${pad(header, inner)}│`);
    const separator = showCost
      ? `  ${themePurple("─".repeat(nameWidth), color)} ${themePurple("─".repeat(9), color)} ${themePurple("─".repeat(4), color)} ${themePurple("─".repeat(costWidth), color)}`
      : `  ${themePurple("─".repeat(nameWidth), color)} ${themePurple("─".repeat(9), color)} ${themePurple("─".repeat(4), color)}`;
    lines.push(padPrefix + `│${pad(separator, inner)}│`);
    for (const entry of visible) {
      const pct = totalForWindow > 0 ? Math.round((entry.totals.recorded_total / totalForWindow) * 100) : 0;
      const count = formatTokenCount(entry.totals.recorded_total).padStart(9);
      const pctStr = `${pct}%`.padStart(4);
      // Derive short name: basename if absolute path, otherwise full
      let display = entry.name;
      if (display.includes("/") && display.length > nameWidth) {
        const parts = display.split("/").filter((p) => p.length > 0);
        const base = parts.at(-1) ?? display;
        const oneUp = parts.length >= 2 ? `${parts.at(-2)}/${base}` : base;
        if (oneUp.length <= nameWidth) display = oneUp;
        else display = base;
      }
      const safe = truncate(display, nameWidth);
      const nameColored = themeCyan(safe.padEnd(nameWidth), color, true);
      const countColored = themeOrange(count, color, true);
      const pctColored = themePurple(pctStr, color);
      if (showCost) {
        const costColored = themeCost(formatCost(entry.cost).padStart(costWidth), color);
        lines.push(padPrefix + `│${pad(`  ${nameColored} ${countColored} ${pctColored} ${costColored}`, inner)}│`);
      } else {
        lines.push(padPrefix + `│${pad(`  ${nameColored} ${countColored} ${pctColored}`, inner)}│`);
      }
      // Second line with breakdown In/Out/Cache for that project under narrow? Only if inner wide
      if (inner >= 50) {
        const breakdown = formatTokenBreakdown(entry.totals);
        if (showCost) {
          const costStr = formatCost(entry.cost);
          const availForBreakdown = Math.max(1, inner - 4 - 2 - [...costStr].length);
          const breakdownTrunc = truncate(breakdown, availForBreakdown);
          const coloredBreakdown = colorizeBreakdown(breakdownTrunc, color);
          const coloredCost = themeCost(costStr, color);
          const combined = `${coloredBreakdown}  ${coloredCost}`;
          lines.push(padPrefix + `│${pad(`    ${combined}`, inner)}│`);
        } else {
          const breakdownTrunc = truncate(breakdown, inner - 4);
          const coloredBreakdown = colorizeBreakdown(breakdownTrunc, color);
          lines.push(padPrefix + `│${pad(`    ${themePurple(coloredBreakdown, color)}`, inner)}│`);
        }
      }
    }
    if (projects.length > visible.length) {
      const more = truncate(`+${projects.length - visible.length} more projects`, inner - 2);
      lines.push(padPrefix + `│${pad(`  ${themePurple(more, color)}`, inner)}│`);
    }
    lines.push(padPrefix + `│${" ".repeat(inner)}│`);
    const windowCostStr = formatCost(cardWindow(snapshot, selected)?.cost);
    const totalLine = showCost
      ? `Total projects: ${projects.length}  ·  Period total: ${formatTokenCount(totalForWindow)}  ·  Period cost: ${windowCostStr}`
      : `Total projects: ${projects.length}  ·  Period total: ${formatTokenCount(totalForWindow)}`;
    lines.push(padPrefix + `│${pad(themePurple(truncate(totalLine, inner), color), inner)}│`);
  }

  lines.push(padPrefix + `│${" ".repeat(inner)}│`);
  lines.push(padPrefix + `│${pad(themePurple(truncate(`p / esc to close  •  ${visible.length > 4 ? "1-6" : "1/2/3/4"} switch period`, inner), color), inner)}│`);
  lines.push(padPrefix + paint(border(panelWidth, "╰", "─", "╯"), ANSI.purpleDeep, color));
  return lines;
}

function renderCredit(width: number, color: boolean, appVersion?: string): string {
  const repo = GITHUB_URL;
  const rawVersion = (appVersion ?? resolveAppVersion()).trim();
  const tag = rawVersion.length === 0
    ? ""
    : rawVersion.startsWith("v") ? rawVersion : `v${rawVersion}`;
  const full = tag.length > 0 ? `Kaan Yaren · ${tag} · ${repo}` : `Kaan Yaren · ${repo}`;
  let plain: string;
  if (width < 45) {
    // Narrow: drop the URL first, keep the version when it fits.
    const shortWithVersion = tag.length > 0 ? `Kaan Yaren · ${tag}` : "Kaan Yaren";
    plain = shortWithVersion.length <= width ? shortWithVersion : "Kaan Yaren";
  } else {
    plain = full;
  }
  const truncated = truncate(plain, width);
  // Use hyperlink OSC 8 when color/ansi enabled — still counts as plain text for width checks (stripAnsi removes it)
  const link = colorEnabled({ isTTY: true, ansi: true, color })
    ? `\u001b]8;;https://github.com/kaanyaren/OC2Token\u0007${truncated}\u001b]8;;\u0007`
    : truncated;
  const colored = paint(link, ANSI.purpleDim, color) as string;
  // Center within width
  const visibleLen = lineWidth(truncated);
  const left = Math.max(0, Math.floor((width - visibleLen) / 2));
  // stripAnsi for final length check: left pad + truncated length <= width (when color false)
  // When color true, link still has OSC 8 but stripAnsi removes it, so same.
  return `${" ".repeat(left)}${colored}`;
}

function renderFooter(
  help: boolean,
  color: boolean,
  width: number,
  visible: ReadonlyArray<DashboardCardKind> = [...DEFAULT_VISIBLE_CARDS],
): string[] {
  const key = (value: string): string => themeOrange(value, color, true);
  // Period segment follows the visible cards: keys 1-6 select slots in order.
  const periodWide = visible
    .map((kind, index) => `${key(String(index + 1))} ${shortCardLabel(kind)}`)
    .join("  ");
  // Static key hints compress to the wide form once slots 5-6 exist.
  const slotHint = visible.length > 4 ? "1-6" : "1/2/3/4";
  const slotRange = visible.length > 4 ? "1-6" : "1-4";
  if (help) {
    if (width < 50) {
      return [
        "",
        panelHeading("Help", width, color, "orange"),
        ` ${key("r")} refresh  ${key(slotHint)} cards ${key("p")} projects`,
        ` ${key("q")} quit  ${key("?")} close`,
      ];
    }
    if (width < 70) {
      return [
        "",
        panelHeading("Help", width, color, "orange"),
        ` ${key("r/R")} Refresh   ${key(slotRange)} Cards   ${key("Tab")} Next card/table`,
        ` ${key("Space")} Collapse   ${key("p")} Projects   ${key("s")} Settings`,
        ` ${key("q")} Quit   ${key("?")} Close help`,
      ];
    }
    return [
      "",
      panelHeading("Help", width, color, "orange"),
      `  ${key("r/R")} Refresh now   ${key(slotRange)} Select visible card   ${key("Tab/Arrows")} Navigate cards`,
      `  ${key("Space")} Expand/collapse breakdown table   ${key("p")} Projects panel   ${key("s")} Settings`,
      `  Click: cards select · table headers/hints collapse · footer acts · ${key("q")} Quit   ${key("?")} Close help`,
      `  Settings: providers · display · card slots (${periodWide}) · refresh slider`,
    ];
  }
  if (width < 50) {
    return [` ${key("r")} ${key(slotHint)} ${key("p")} ${key("s")} ${key("q")} ${key("?")}`];
  }
  if (width < 70) {
    // Keep footer under 50 chars so width=50 still truncates correctly
    if (width < 60) {
      return [` ${key("r")} Refresh  ${key(slotHint)} ${key("p")} Proj ${key("s")} ${key("q")} Quit ${key("?")} Help`];
    }
    return [` ${key("r")} Refresh  ${key("1/2/3/4")} Periods  ${key("p")} Proj ${key("s")} ${key("q")} Quit ${key("?")} Help`];
  }
  if (width < 78) {
    return [` ${key("r")} ${periodWide}  ${key("p")} ${key("s")} ${key("q")} ${key("?")}`];
  }
  if (width < 90) {
    return [` ${key("r")} ${periodWide}  ${key("p")} Proj  ${key("s")} Settings  ${key("q")} Quit  ${key("?")} Help`];
  }
  if (width < 120) {
    return [
      ` ${key("r")} Refresh  ${periodWide}  ${key("p")} Projects  ${key("s")} Settings  ${key("q")} Quit  ${key("?")} Help`,
    ];
  }
  return [
    "",
    ` ${key("r")} Refresh   ${periodWide}   ${key("Tab/Arrows")} Navigate   ${key("p")} Projects   ${key("s")} Settings   ${key("q")} Quit   ${key("?")} Help`,
  ];
}

/** Dashboard action triggered by clicking a footer token. */
export type FooterClickAction =
  | "refresh"
  | "projects"
  | "settings"
  | "quit"
  | "help"
  /** Numeric keys 1-6 select a visible card slot in order. */
  | { readonly slot: number }
  /** Named period tokens select a card kind directly. */
  | { readonly card: DashboardCardKind };

/**
 * Map a footer token (whitespace-delimited word under the cursor) to its
 * dashboard action. Returns undefined for decorative tokens ("Periods",
 * "Navigate", "1/2/3/4", …). Pure helper for mouse click handling.
 */
export function footerClickAction(token: string): FooterClickAction | undefined {
  switch (token) {
    case "r":
    case "Refresh":
      return "refresh";
    case "1":
    case "2":
    case "3":
    case "4":
    case "5":
    case "6":
      return { slot: Number(token) - 1 };
    case "Hour":
      return { card: "hour" };
    case "Today":
      return { card: "day" };
    case "Week":
      return { card: "week" };
    case "Month":
      return { card: "month" };
    case "15m":
      return { card: "15m" };
    case "30m":
      return { card: "30m" };
    case "2h":
      return { card: "2h" };
    case "5h":
      return { card: "5h" };
    case "p":
    case "Proj":
    case "Projects":
      return "projects";
    case "s":
    case "Settings":
      return "settings";
    case "q":
    case "Quit":
      return "quit";
    case "?":
    case "Help":
      return "help";
    default:
      return undefined;
  }
}

/**
 * Find the whitespace-delimited token under 1-based column `cx` in an
 * already ANSI-stripped line. Returns undefined when the column is blank.
 */
export function footerTokenAtX(line: string, cx: number): string | undefined {
  const re = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(line)) !== null) {
    const start = match.index + 1;
    if (cx >= start && cx < start + match[0].length) return match[0];
  }
  return undefined;
}

export function renderDashboard(
  input: DashboardSnapshotInput,
  options: DashboardRenderOptions = {},
): string {
  const snapshot = normalizeDashboardSnapshot(input);
  // Reserve two columns on each side for a consistent application gutter.
  // Content is rendered at the inner width so borders, tables, and overlays
  // all share the same outer padding without relying on terminal wrapping.
  const terminalWidth = Math.max(20, options.width ?? 100);
  const width = Math.max(1, terminalWidth - APP_PADDING * 2);
  const color = colorEnabled(options);
  if (options.settings?.visible === true) {
    const panel = renderSettingsPanel(options.settings, width, color);
    const rows = options.height !== undefined && Number.isFinite(options.height)
      ? Math.max(1, Math.floor(options.height))
      : panel.length;
    const lines: string[] = [];
    if (rows >= panel.length) {
      const topPad = Math.floor((rows - panel.length) / 2);
      const bottomPad = rows - panel.length - topPad;
      for (let i = 0; i < topPad; i += 1) lines.push("");
      lines.push(...panel);
      for (let i = 0; i < bottomPad; i += 1) lines.push("");
    } else {
      const focusedRow = panel.findIndex((line) => line.includes("▶ "));
      const focusIndex = focusedRow === -1 ? 0 : focusedRow;
      const start = Math.max(0, Math.min(panel.length - rows, focusIndex - Math.floor(rows / 2)));
      lines.push(...panel.slice(start, start + rows));
    }
    const outerPadding = " ".repeat(APP_PADDING);
    const content = lines
      .map((line) => `${outerPadding}${pad(truncateVisible(line, width), width)}${outerPadding}`)
      .join("\n");
    return options.previousLineCount === undefined
      ? content
      : renderInPlace(content, options.previousLineCount, options as AnsiOptions);
  }
  const selected = options.selectedWindow ?? "day";
  const requestedNow = options.now === undefined ? snapshot.windows.hour.window.to : new Date(options.now);
  const now = Number.isNaN(requestedNow.getTime()) ? snapshot.windows.hour.window.to : requestedNow;
  const visibleCards = normalizeVisibleCards(options.visibleCards);
  const lines = renderHeader(color, width);
  const grid = cardGridColumns(width, visibleCards.length);
  const cardWidth = grid.cardWidth;
  const cards = visibleCards.map((kind) => cardLines(
    kind,
    cardWindow(snapshot, kind),
    cardWidth,
    color,
    selected === kind,
    now,
  ));

  if (grid.columns > 1) {
    for (let index = 0; index < cards.length; index += grid.columns) {
      lines.push(...composeCards(cards.slice(index, index + grid.columns)));
    }
  } else {
    for (const card of cards) lines.push(...card);
  }

  if (options.liveTps !== undefined && options.settings?.showLiveTps !== false) {
    lines.push("");
    lines.push(...renderLiveTps(options.liveTps, color, width, options.settings?.liveTpsSize ?? 3));
  }

  lines.push("");
  lines.push(...renderTrend(snapshot, selected, color, width, now));
  lines.push("");
  const selectedData = cardWindow(snapshot, selected);
  const breakdownWidths = breakdownColumnWidths([
    ...selectedData.models,
    ...selectedData.providers,
    ...selectedData.projects,
  ]);
  const collapsed = options.collapsedTables ?? {};
  const focused = options.focusedTable;
  lines.push(...renderBreakdown(`Models · ${cardTitle(selected)}`, selectedData.models, color, width, "purple", breakdownWidths, collapsed.models === true, focused === "models"));
  if (options.settings?.showProvidersTable !== false) {
    lines.push(...renderBreakdown(`Providers · ${cardTitle(selected)}`, selectedData.providers, color, width, "orange", breakdownWidths, collapsed.providers === true, focused === "providers"));
  }
  if (options.settings?.showProjectsTable !== false) {
    lines.push(...renderBreakdown(`Projects · ${cardTitle(selected)}`, selectedData.projects, color, width, "cyan", breakdownWidths, collapsed.projects === true, focused === "projects"));
  }
  if (snapshot.coverage.errors.length > 0) {
    lines.push("");
    lines.push(emphasis("Coverage errors", color));
    for (const error of snapshot.coverage.errors.slice(0, 5)) {
      const message = (error as { message?: string }).message;
      const label = message ? safeLabel(message) : safeIdentifier(error.code);
      lines.push(`  ${label}${error.sessionID ? ` (${safeIdentifier(error.sessionID)})` : ""}`);
    }
  }
  // Footer block: status, footer, panels, credit. When a terminal height is
  // known, blank-pad above it so the block sits at the bottom row. Cards,
  // trend, and tables stay top-anchored, so click regions never shift.
  const footerBlock = [
    ...renderStatusBox(snapshot, color, width),
    ...renderFooter(options.help === true, color, width, visibleCards),
  ];

  if (options.projects?.visible === true) {
    footerBlock.push("");
    footerBlock.push(...renderProjectsPanel(snapshot, selected, width, color, visibleCards));
  }

  footerBlock.push("");
  footerBlock.push(renderCredit(width, color, options.appVersion));

  if (options.height !== undefined && Number.isFinite(options.height)) {
    const blanks = Math.max(0, Math.floor(options.height) - lines.length - footerBlock.length);
    for (let i = 0; i < blanks; i += 1) lines.push("");
  }
  lines.push(...footerBlock);

  const outerPadding = " ".repeat(APP_PADDING);
  const content = lines
    .map((line) => `${outerPadding}${pad(truncateVisible(line, width), width)}${outerPadding}`)
    .join("\n");
  return options.previousLineCount === undefined
    ? content
    : renderInPlace(content, options.previousLineCount, options as AnsiOptions);
}

export const renderTUI = renderDashboard;
export const renderTerminalDashboard = renderDashboard;
