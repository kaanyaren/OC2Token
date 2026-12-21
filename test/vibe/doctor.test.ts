import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runVibeDoctor } from "../../src/vibe/doctor.js";

test("runVibeDoctor reports missing stores and readable Vibe metadata", async () => {
  const previous = process.env.VIBE_HOME;
  const root = await fs.mkdtemp(join(tmpdir(), "oc2token-vibe-doctor-"));
  try {
    process.env.VIBE_HOME = root;
    const missing = await runVibeDoctor();
    assert.equal(missing.name, "vibe");
    assert.equal(missing.ok, false);
    assert.equal(missing.missing, true);

    const directory = join(root, "logs", "session", "unified", "session-one");
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      join(directory, "meta.json"),
      JSON.stringify({
        session_id: "session-one",
        token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      }),
      "utf8",
    );
    const found = await runVibeDoctor();
    assert.equal(found.name, "vibe");
    assert.equal(found.ok, true);
    assert.match(found.message, /metadata JSON parse OK/);
  } finally {
    if (previous === undefined) delete process.env.VIBE_HOME;
    else process.env.VIBE_HOME = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});
