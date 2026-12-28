import { join } from "node:path";
import type { Arguments } from "#src/app/arguments.ts";
import { githubNote } from "#src/app/github-notes.ts";
import type { Output } from "#src/app/output.ts";
import { projectRoot } from "#src/app/project-root.ts";
import {
  type CheckVerdict,
  findMissingEntry,
  formatVerdict,
  isPassingState,
  openCheckMemory,
  runConductorCheck,
  runProjectTests,
  stateOfDiagnostics,
} from "#src/capabilities/enforcement/index.ts";
import { stateHome } from "#src/shared/state-dir.ts";

/** The answers of earlier checks, kept outside every project. */
export function sharedMemory() {
  return openCheckMemory(join(stateHome(), "check-memory.db"));
}

/** Adds what only running the project can show: its tests, and whether anything starts it. */
async function withTests(root: string, ref: string, verdict: CheckVerdict): Promise<CheckVerdict> {
  const entryFinding = findMissingEntry(root, ref, null);
  const testFinding = await runProjectTests(root, ref);
  const diagnostics = [...verdict.diagnostics, ...[entryFinding, testFinding].filter((finding) => finding !== null)];
  return { ...verdict, diagnostics, state: stateOfDiagnostics(diagnostics) };
}

/**
 * Judges a commit, or with `--work` what lies in the folder now. It reads no
 * setting of the project, so nothing there can change what is checked or how.
 * Exit 0 only for a compliant verdict.
 */
export async function runCheckCommand({ places, options }: Arguments, output: Output): Promise<number> {
  const isWork = options.work === true;
  const root = isWork ? projectRoot(places[0] ?? ".") : (places[0] ?? ".");
  const memory = options.quick || isWork ? sharedMemory() : null;
  const ref = options.ref ?? null;
  const judged = runConductorCheck(root, { ref, memory, isWork, base: options.base ?? null });
  memory?.close();
  const verdict = options.tests && !isWork ? await withTests(root, ref ?? "HEAD", judged) : judged;
  output.line(options.json ? JSON.stringify(verdict, null, 2) : formatVerdict(verdict));
  if (options.github) for (const finding of verdict.diagnostics) output.line(githubNote(finding));
  return isPassingState(verdict.state) ? 0 : 1;
}
