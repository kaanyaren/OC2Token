export const ANSI = Object.freeze({
  reset: "\u001b[0m",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  underline: "\u001b[4m",
  underlineOff: "\u001b[24m",
  mouseEnable: "\u001b[?1000h\u001b[?1006h",
  mouseDisable: "\u001b[?1006l\u001b[?1000l",
  // CodeBurn-inspired terminal palette: violet carries structure, orange
  // carries focus and activity. 256-color escapes work in Terminal.app,
  // iTerm2, and modern CI TTYs without requiring a background color.
  purple: "\u001b[38;5;141m",
  purpleDeep: "\u001b[38;5;99m",
  purpleBright: "\u001b[38;5;183m",
  purpleDim: "\u001b[38;5;103m",
  orange: "\u001b[38;5;208m",
  orangeBright: "\u001b[38;5;214m",
  cyan: "\u001b[36m",
  blue: "\u001b[34m",
  green: "\u001b[32m",
  yellow: "\u001b[33m",
  red: "\u001b[31m",
  white: "\u001b[37m",
  whiteBright: "\u001b[97m",
  // Zebra striping for breakdown tables (color mode only): subtle dark-gray
  // row background. Assumes a dark terminal like the rest of this theme.
  bgZebra: "\u001b[48;5;236m",
  clearLine: "\u001b[2K",
  cursorHome: "\u001b[H",
  cursorHide: "\u001b[?25l",
  cursorShow: "\u001b[?25h",
  // Synchronized output (DECSET 2026): terminals that support it present the
  // wrapped frame atomically, avoiding tearing and flicker during redraws.
  syncBegin: "\u001b[?2026h",
  syncEnd: "\u001b[?2026l",
});

/** 1-based cursor position (CUP) escape. */
export function cursorTo(row: number, column = 1): string {
  return `\u001b[${row};${column}H`;
}

/**
 * Whether synchronized output should be used for this terminal environment.
 * An explicit OC2TOKEN_SYNC_OUTPUT override wins; otherwise multiplexers and
 * SSH sessions fall back to plain redraws, as does TERM=dumb.
 */
export function synchronizedOutputSupported(env: NodeJS.ProcessEnv = process.env): boolean {
  const override = env.OC2TOKEN_SYNC_OUTPUT;
  if (override === "1" || override === "true") return true;
  if (override === "0" || override === "false") return false;
  if (env.TERM === "dumb") return false;
  if (env.TMUX || env.STY || env.ZELLIJ || env.SSH_CONNECTION || env.SSH_TTY) return false;
  return true;
}

export interface AnsiOptions {
  readonly isTTY?: boolean;
  readonly ansi?: boolean;
  readonly color?: boolean;
}

export function ansiEnabled(options: AnsiOptions = {}): boolean {
  if (options.isTTY !== true) return false;
  return options.ansi !== false;
}

export function colorEnabled(options: AnsiOptions = {}): boolean {
  if (!ansiEnabled(options) || options.color === false) return false;
  if (typeof process !== "undefined" && process.env.NO_COLOR !== undefined) return false;
  return true;
}

export function paint(value: string, code: string, enabled: boolean): string {
  return enabled ? code + value + ANSI.reset : value;
}

export function emphasis(value: string, enabled: boolean): string {
  return paint(value, ANSI.bold, enabled);
}

export function themePurple(value: string, enabled: boolean, bright = false): string {
  return paint(value, bright ? ANSI.purpleBright : ANSI.purple, enabled);
}

export function themeOrange(value: string, enabled: boolean, bright = false): string {
  return paint(value, bright ? ANSI.orangeBright : ANSI.orange, enabled);
}

export function themeCyan(value: string, enabled: boolean, bright = false): string {
  return paint(value, ANSI.cyan, enabled);
}

export function themeGreen(value: string, enabled: boolean, bright = false): string {
  return paint(value, ANSI.green, enabled);
}

export function themeBlue(value: string, enabled: boolean, bright = false): string {
  return paint(value, ANSI.blue, enabled);
}

export function themeIn(value: string, enabled: boolean): string {
  return paint(value, ANSI.cyan, enabled);
}

export function themeOut(value: string, enabled: boolean): string {
  return paint(value, ANSI.orange, enabled);
}

export function themeCache(value: string, enabled: boolean): string {
  return paint(value, ANSI.green, enabled);
}

function paintUnderline(value: string, code: string, enabled: boolean): string {
  return enabled ? ANSI.underline + code + value + ANSI.reset : value;
}

export function underline(value: string, enabled: boolean): string {
  return paint(value, ANSI.underline, enabled);
}

export function themeInUnderline(value: string, enabled: boolean): string {
  return paintUnderline(value, ANSI.cyan, enabled);
}

export function themeOutUnderline(value: string, enabled: boolean): string {
  return paintUnderline(value, ANSI.orange, enabled);
}

export function themeCacheUnderline(value: string, enabled: boolean): string {
  return paintUnderline(value, ANSI.green, enabled);
}

export function themeCost(value: string, enabled: boolean): string {
  return paint(value, ANSI.yellow, enabled);
}

export function themeYellow(value: string, enabled: boolean): string {
  return paint(value, ANSI.yellow, enabled);
}

export function themeWhite(value: string, enabled: boolean, bright = false): string {
  return paint(value, bright ? ANSI.whiteBright : ANSI.white, enabled);
}

/**
 * Wrap a fully-composed row line with the zebra background. Inner segments
 * each end with a reset that would clear the background, so re-emit it after
 * every reset. Zero-width for layout: stripAnsi removes these escapes, so
 * pad()/lineWidth() results are unaffected. Gated on color — plain output
 * never receives background escapes.
 */
export function zebraRow(value: string, striped: boolean, enabled: boolean): string {
  if (!enabled || !striped) return value;
  return ANSI.bgZebra + value.split(ANSI.reset).join(ANSI.reset + ANSI.bgZebra) + ANSI.reset;
}

export function statusColor(
  value: string,
  state: "complete" | "partial" | "stale",
  enabled: boolean,
): string {
  const code = state === "complete" ? ANSI.green : state === "partial" ? ANSI.yellow : ANSI.red;
  return paint(value, code, enabled);
}

/**
 * Return an in-place frame. It homes the cursor and erases each rendered line,
 * so redraws do not append stale content or require a full terminal clear.
 */
export function renderInPlace(
  content: string,
  previousLineCount = 0,
  options: AnsiOptions = {},
): string {
  if (!ansiEnabled(options)) return content;
  const lines = content.split("\n");
  const lineCountToErase = Math.max(previousLineCount, lines.length);
  const frame = lines.map((line) => ANSI.clearLine + line).join("\n");
  const trailing = Array.from({ length: Math.max(0, lineCountToErase - lines.length) }, () => ANSI.clearLine).join("\n");
  return ANSI.cursorHome + frame + (trailing ? "\n" + trailing : "");
}

export function terminalCleanup(options: AnsiOptions = {}): string {
  return ansiEnabled(options) ? ANSI.cursorShow + ANSI.reset : "";
}
