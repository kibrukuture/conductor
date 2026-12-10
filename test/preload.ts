import { appendFileSync } from "node:fs";

// Tests must not run the real repo gate recursively. Production defaults to
// `bun run gate`; the suite overrides it with a cheap command.
process.env["CONDUCTOR_REPO_GATE"] = "true";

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
