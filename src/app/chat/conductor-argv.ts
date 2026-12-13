import { fileURLToPath } from "node:url";

/** How Conductor starts itself again for work that must not hold up the screen. */
export const CONDUCTOR_ARGV: readonly string[] = [
  process.execPath,
  // The same flags as in bin/conductor.ts: nothing of the folder it starts in is loaded.
  "--config=/dev/null",
  "--no-env-file",
  fileURLToPath(new URL("../../../bin/conductor.ts", import.meta.url)),
];
