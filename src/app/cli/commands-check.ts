import { resolve } from "node:path";
import type { parseArgs } from "#src/app/cli/setup.ts";
import { formatVerdict, isPassingState, runConductorCheck } from "#src/capabilities/enforcement/index.ts";
import { flag } from "#src/shared/core.ts";

/**
 * `conductor check [path] [--ref <commit>] [--json]`. It reads no config and
 * no database, so nothing in the target can change what it checks or how.
 * Exit 0 only for a compliant verdict.
 */
export function runCheckCommand(parsed: ReturnType<typeof parseArgs>, out: (text: string) => void): number {
  const target = resolve(parsed.positionalArgs[1] ?? ".");
  const verdict = runConductorCheck(target, { ref: flag(parsed.flags, "ref") ?? null });
  out(parsed.flags["json"] === true ? JSON.stringify(verdict, null, 2) : formatVerdict(verdict));
  return isPassingState(verdict.state) ? 0 : 1;
}
