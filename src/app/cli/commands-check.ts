import { join, resolve } from "node:path";
import type { parseArgs } from "#src/app/cli/setup.ts";
import {
  formatVerdict,
  isPassingState,
  openCheckMemory,
  runConductorCheck,
} from "#src/capabilities/enforcement/index.ts";
import { flag } from "#src/shared/core.ts";
import { stateHome } from "#src/shared/state-dir.ts";

/**
 * `conductor check [path] [--ref <commit>] [--json]`. It reads no config and
 * no database, so nothing in the target can change what it checks or how.
 * Exit 0 only for a compliant verdict. `--quick` takes answers for unchanged
 * files from last time; what decides a merge never does.
 */
export function runCheckCommand(parsed: ReturnType<typeof parseArgs>, out: (text: string) => void): number {
  const target = resolve(parsed.positionalArgs[1] ?? ".");
  const isQuick = parsed.flags["quick"] === true;
  const memory = isQuick ? openCheckMemory(join(stateHome(), "check-memory.db")) : null;
  const verdict = runConductorCheck(target, { ref: flag(parsed.flags, "ref") ?? null, memory });
  memory?.close();
  out(parsed.flags["json"] === true ? JSON.stringify(verdict, null, 2) : formatVerdict(verdict));
  return isPassingState(verdict.state) ? 0 : 1;
}
