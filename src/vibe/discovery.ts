import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_SESSION_FILES = 50_000;
const MAX_DISCOVERY_ENTRIES = 50_000;
const MAX_ENTRIES_PER_DIR = 10_000;
const SKIPPED_DIRECTORIES = new Set(["plugins", "active", "continue-pointers", "tool-results"]);

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

/** `${VIBE_HOME:-~/.vibe}/logs/session`, with an optional direct override. */
export function defaultVibeSessionsDirectory(): string {
  const direct = process.env.VIBE_SESSION_DIR ?? process.env.VIBE_SESSIONS_DIR;
  if (typeof direct === "string" && direct.trim().length > 0) {
    return expandHome(direct.trim());
  }
  const vibeHome = process.env.VIBE_HOME;
  const base =
    typeof vibeHome === "string" && vibeHome.trim().length > 0 ? expandHome(vibeHome.trim()) : join(homedir(), ".vibe");
  return join(base, "logs", "session");
}

function readDirEntries(directory: string): Dirent[] {
  try {
    const entries = readdirSync(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    return entries.slice(0, MAX_ENTRIES_PER_DIR);
  } catch {
    return [];
  }
}

function isRegularFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Find Vibe session metadata without following symlinks. Both the current
 * `unified/<session-id>/meta.json` layout and older session directories are
 * accepted; plugin state and active lock directories are deliberately ignored.
 */
export function discoverVibeSessionFiles(root?: string): string[] {
  const sessionRoot = root ?? defaultVibeSessionsDirectory();
  const files: string[] = [];
  const seen = new Set<string>();
  let visited = 0;

  const walk = (directory: string): void => {
    if (files.length >= MAX_SESSION_FILES || visited >= MAX_DISCOVERY_ENTRIES) return;
    for (const entry of readDirEntries(directory)) {
      if (files.length >= MAX_SESSION_FILES || visited >= MAX_DISCOVERY_ENTRIES) return;
      visited += 1;
      if (entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name) || entry.name.startsWith(".")) continue;
        walk(path);
      } else if (entry.isFile() && entry.name === "meta.json" && isRegularFile(path) && !seen.has(path)) {
        seen.add(path);
        files.push(path);
      }
    }
  };

  walk(sessionRoot);
  return files.sort();
}
