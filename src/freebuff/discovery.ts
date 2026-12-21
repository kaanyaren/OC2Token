import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Bounds so a huge home directory can never hang discovery. */
const MAX_CHAT_FILES = 20_000;
const MAX_DATABASE_FILES = 5_000;
const MAX_ENTRIES_PER_DIR = 10_000;
const MAX_DISCOVERY_ENTRIES = 20_000;

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

function envCliRoots(): string[] | undefined {
  for (const name of ["FREEBUFF_CONFIG_DIR", "FREEBUFF_DATA_DIR", "CODEBUFF_DATA_DIR"]) {
    const raw = process.env[name];
    if (typeof raw !== "string" || raw.trim().length === 0) continue;
    const roots: string[] = [];
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length === 0) continue;
      roots.push(expandHome(trimmed));
    }
    if (roots.length > 0) return [...new Set(roots)];
  }
  return undefined;
}

/**
 * Freebuff CLI shares the manicode config roots with paid Codebuff. Explicit
 * environment overrides win in FREEBUFF_CONFIG_DIR → FREEBUFF_DATA_DIR →
 * CODEBUFF_DATA_DIR order; each accepts a comma-separated list.
 */
export function defaultFreebuffCliRoots(): string[] {
  const overridden = envCliRoots();
  if (overridden !== undefined) return overridden;
  return [
    join(homedir(), ".config", "manicode"),
    join(homedir(), ".config", "manicode-dev"),
    join(homedir(), ".config", "manicode-staging"),
  ];
}

export function defaultFreebuffDesktopProjectsDirectory(): string {
  const statePath = process.env.FREEBUFF_DESKTOP_STATE_PATH;
  if (typeof statePath === "string" && statePath.trim().length > 0) {
    return join(dirname(expandHome(statePath.trim())), "projects");
  }
  return join(homedir(), ".config", "freebuff-desktop", "projects");
}

export interface FreebuffCliChatFile {
  readonly root: string;
  readonly projectDirectory: string;
  readonly chatID: string;
  readonly chatDirectory: string;
  readonly filePath: string;
}

function readDirEntries(directory: string): Dirent[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  return entries.slice(0, MAX_ENTRIES_PER_DIR);
}

/**
 * Walk `<root>/projects/<project-dir>/chats/<chat-id>/chat-messages.json`.
 * Fixed depth only, symlinks skipped, deterministic sorted output.
 */
export function discoverFreebuffCliChatEntries(root: string): FreebuffCliChatFile[] {
  const results: FreebuffCliChatFile[] = [];
  const seen = new Set<string>();
  let visited = 0;
  const projectsDirectory = join(root, "projects");

  for (const projectEntry of readDirEntries(projectsDirectory)) {
    if (results.length >= MAX_CHAT_FILES || visited >= MAX_DISCOVERY_ENTRIES) break;
    visited += 1;
    if (projectEntry.isSymbolicLink() || !projectEntry.isDirectory()) continue;
    const chatsDirectory = join(projectsDirectory, projectEntry.name, "chats");
    for (const chatEntry of readDirEntries(chatsDirectory)) {
      if (results.length >= MAX_CHAT_FILES || visited >= MAX_DISCOVERY_ENTRIES) break;
      visited += 1;
      if (chatEntry.isSymbolicLink() || !chatEntry.isDirectory()) continue;
      const chatDirectory = join(chatsDirectory, chatEntry.name);
      const filePath = join(chatDirectory, "chat-messages.json");
      if (seen.has(filePath)) continue;
      let stats;
      try {
        stats = lstatSync(filePath);
      } catch {
        continue;
      }
      if (stats.isSymbolicLink() || !stats.isFile()) continue;
      seen.add(filePath);
      results.push({
        root,
        projectDirectory: projectEntry.name,
        chatID: chatEntry.name,
        chatDirectory,
        filePath,
      });
    }
  }

  results.sort((left, right) => left.filePath.localeCompare(right.filePath));
  return results;
}

export function discoverFreebuffCliChats(root?: string): string[] {
  const roots = root === undefined ? defaultFreebuffCliRoots() : [root];
  const seen = new Set<string>();
  const files: string[] = [];
  for (const base of roots) {
    for (const entry of discoverFreebuffCliChatEntries(base)) {
      if (files.length >= MAX_CHAT_FILES) break;
      if (seen.has(entry.filePath)) continue;
      seen.add(entry.filePath);
      files.push(entry.filePath);
    }
  }
  return files.sort();
}

/** Discover `<projects>/<project>/desktop-v2.db` databases (sorted, no symlinks). */
export function discoverFreebuffDesktopDatabases(projectsDir?: string): string[] {
  const directory = projectsDir ?? defaultFreebuffDesktopProjectsDirectory();
  const results: string[] = [];
  const seen = new Set<string>();
  let visited = 0;

  for (const projectEntry of readDirEntries(directory)) {
    if (results.length >= MAX_DATABASE_FILES || visited >= MAX_DISCOVERY_ENTRIES) break;
    visited += 1;
    if (projectEntry.isSymbolicLink() || !projectEntry.isDirectory()) continue;
    const dbPath = join(directory, projectEntry.name, "desktop-v2.db");
    if (seen.has(dbPath)) continue;
    let stats;
    try {
      stats = lstatSync(dbPath);
    } catch {
      continue;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) continue;
    seen.add(dbPath);
    results.push(dbPath);
  }

  return results.sort();
}
