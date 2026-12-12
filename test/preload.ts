import { afterAll } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Everything a test file writes goes into one folder, removed when its process ends.
const testDir = realpathSync(mkdtempSync(join(tmpdir(), "conductor-tests-")));
process.env["TMPDIR"] = testDir;
afterAll(() => rmSync(testDir, { recursive: true, force: true }));

// Tests never touch the owner's real state folder: every worker gets its own.
// Bun hands a spawned child the environment the process started with, so a
// test that spawns Conductor must pass `env: { ...process.env }` explicitly.
process.env["CONDUCTOR_STATE_HOME"] = mkdtempSync(join(testDir, "state-"));

// Every worker of a suite pass records its pid, so the runner can reap a worker
// that escapes its parent's process group instead of trusting the group alone.
const runMarker = process.env["CONDUCTOR_SUITE_RUN"];
// Without its folder the runner already finished, and there is nothing to reap.
if (runMarker && existsSync(dirname(runMarker))) appendFileSync(runMarker, `${process.pid}\n`);
