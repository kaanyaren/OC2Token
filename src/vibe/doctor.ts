import { readFileSync } from "node:fs";

import { discoverVibeSessionFiles } from "./discovery.js";

export interface VibeDoctorCheck {
  readonly name: "vibe";
  readonly ok: boolean;
  /** No local Vibe session store exists; default doctor treats this as optional. */
  readonly missing?: boolean;
  readonly message: string;
}

export async function runVibeDoctor(): Promise<VibeDoctorCheck> {
  let files: string[];
  try {
    files = discoverVibeSessionFiles();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name: "vibe", ok: false, message: `Mistral Vibe discovery failed: ${message}` };
  }
  if (files.length === 0) {
    return { name: "vibe", ok: false, missing: true, message: "No Mistral Vibe session files found" };
  }

  let content: string;
  try {
    content = readFileSync(files[0]!, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      name: "vibe",
      ok: false,
      message: `Found ${files.length} Mistral Vibe session file(s) but metadata read failed: ${message}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    return {
      name: "vibe",
      ok: false,
      message: `Found ${files.length} Mistral Vibe session file(s) but metadata JSON parse failed`,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      name: "vibe",
      ok: false,
      message: `Found ${files.length} Mistral Vibe session file(s) but metadata is not an object`,
    };
  }
  return {
    name: "vibe",
    ok: true,
    message: `Found ${files.length} Mistral Vibe session file(s); metadata JSON parse OK`,
  };
}
