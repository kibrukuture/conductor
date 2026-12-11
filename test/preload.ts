import { appendFileSync } from "node:fs";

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
