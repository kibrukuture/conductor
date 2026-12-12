import { fileURLToPath } from "node:url";

/** How Conductor starts itself again for work that must not hold up the screen. */
export const CONDUCTOR_ARGV: readonly string[] = [
  process.execPath,
  fileURLToPath(new URL("../../../bin/conductor.ts", import.meta.url)),
];
