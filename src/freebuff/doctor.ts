import { promises as nodeFs } from "node:fs";

import {
  defaultFreebuffCliRoots,
  discoverFreebuffCliChats,
  discoverFreebuffDesktopDatabases,
} from "./discovery.js";
import type { FreebuffCollectionOptions } from "./scanner.js";

export interface FreebuffDoctorCheck {
  readonly name: "freebuff";
  readonly ok: boolean;
  /** No Freebuff CLI chat or Desktop database exists; doctor treats this as optional. */
  readonly missing?: boolean;
  readonly message: string;
}

const DOCTOR_MAX_CHAT_BYTES = 32 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function runFreebuffDoctor(options: FreebuffCollectionOptions = {}): Promise<FreebuffDoctorCheck> {
  let cliChats: string[];
  let databases: string[];
  try {
    const roots = options.cliRoots ?? defaultFreebuffCliRoots();
    const seen = new Set<string>();
    cliChats = [];
    for (const root of roots) {
      for (const file of discoverFreebuffCliChats(root)) {
        if (seen.has(file)) continue;
        seen.add(file);
        cliChats.push(file);
      }
    }
    cliChats.sort();
    databases = discoverFreebuffDesktopDatabases(options.desktopProjectsDirectory);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name: "freebuff", ok: false, message: `Freebuff discovery failed: ${message}` };
  }

  if (cliChats.length === 0 && databases.length === 0) {
    return {
      name: "freebuff",
      ok: false,
      missing: true,
      message: "No Freebuff CLI chats or Desktop databases found",
    };
  }

  const foundMessage = `Found ${cliChats.length} Freebuff CLI chat(s) and ${databases.length} Desktop database(s)`;
  if (cliChats.length === 0) {
    return { name: "freebuff", ok: true, message: foundMessage };
  }

  const file = cliChats[0]!;
  try {
    const stats = await nodeFs.stat(file);
    if (stats.size > DOCTOR_MAX_CHAT_BYTES) {
      return { name: "freebuff", ok: true, message: `${foundMessage}; first CLI chat too large to inspect` };
    }
    const content = await nodeFs.readFile(file, "utf8");
    const parsed = JSON.parse(content) as unknown;
    const messages = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.messages)
        ? parsed.messages
        : [];
    const hasUsage = messages.some((message) => {
      if (!isRecord(message) || !isRecord(message.metadata)) return false;
      return isRecord(message.metadata.usage);
    });
    const hasEstimableContent = messages.some((message) => {
      if (!isRecord(message) || typeof message.variant !== "string" || message.variant !== "ai") return false;
      return Array.isArray(message.blocks) && message.blocks.length > 0;
    });
    const usageStatus = hasUsage
      ? "exact usage found"
      : hasEstimableContent
        ? "older CLI without exact counters; usage estimated from message text"
        : "JSON parse OK (no usage entries yet)";
    return {
      name: "freebuff",
      ok: true,
      message: `${foundMessage}; ${usageStatus}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      name: "freebuff",
      ok: false,
      message: `${foundMessage} but first CLI chat read/JSON parse failed: ${message}`,
    };
  }
}
