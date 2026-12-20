import { ANSI, ansiEnabled, cursorTo, terminalCleanup, type AnsiOptions } from "./ansi.js";

export interface StableRedrawOptions extends AnsiOptions {
  readonly previousLineCount?: number;
  /** Wrap emitted frames in synchronized-output escapes when true. */
  readonly synchronized?: boolean;
}

/**
 * Stateful writer-independent redraw helper for an event-loop-owned terminal.
 * Tracks the previously rendered lines and emits only rows whose content
 * changed, using absolute cursor addressing so frames never scroll.
 */
export class StableRedraw {
  private previousLines: string[] = [];
  private needsFullPaint = false;

  render(content: string, options: StableRedrawOptions = {}): string {
    const lines = content.split("\n");
    if (!ansiEnabled(options)) {
      this.previousLines = lines;
      this.needsFullPaint = true;
      return content;
    }

    const previous = this.previousLines;
    const firstPaint = previous.length === 0 || this.needsFullPaint;
    const priorCount = Math.max(previous.length, options.previousLineCount ?? 0);
    const segments: string[] = [];

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (firstPaint || previous[index] !== line) {
        segments.push(cursorTo(index + 1, 1) + ANSI.clearLine + line);
      }
    }
    // Clear rows that existed before (or were reserved by previousLineCount)
    // but are gone from the new frame.
    for (let index = lines.length; index < priorCount; index += 1) {
      if (firstPaint || previous[index] !== undefined) {
        segments.push(cursorTo(index + 1, 1) + ANSI.clearLine);
      }
    }

    this.previousLines = lines;
    this.needsFullPaint = false;
    if (segments.length === 0) return "";
    const frame = segments.join("");
    return options.synchronized === true ? ANSI.syncBegin + frame + ANSI.syncEnd : frame;
  }

  reset(): void {
    this.previousLines = [];
    this.needsFullPaint = false;
  }

  cleanup(options: StableRedrawOptions = {}): string {
    this.reset();
    return terminalCleanup(options);
  }

  get lineCount(): number {
    return this.previousLines.length;
  }
}

export function createStableRedraw(): StableRedraw {
  return new StableRedraw();
}
