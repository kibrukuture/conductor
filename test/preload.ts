import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests never touch the owner's real state folder: every worker gets its own.
// Bun hands a spawned child the environment the process started with, so a
// test that spawns Conductor must pass `env: { ...process.env }` explicitly.
process.env["CONDUCTOR_STATE_HOME"] = mkdtempSync(join(tmpdir(), "conductor-state-"));

// Every worker of a suite pass records its pid, so the runner can reap a worker
// that escapes its parent's process group instead of trusting the group alone.
const runMarker = process.env["CONDUCTOR_SUITE_RUN"];
if (runMarker) {
  try {
    appendFileSync(runMarker, `${process.pid}\n`);
  } catch {
    // the runner already finished; there is nothing to reap
  }
}
