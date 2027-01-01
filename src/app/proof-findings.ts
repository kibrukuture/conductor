import { startsOfCommit, startsOfFolder } from "#src/app/main-branch.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/index.ts";
import {
  checkProofs,
  filesAtCommit,
  filesInFolder,
  openAnswerMemory,
  openingKey,
  type ProofCheck,
} from "#src/capabilities/proofs/index.ts";

/** Compares with each of these commits, the nearest first. What it says of a file is not said again in other words. */
async function sinceEach(
  root: string,
  starts: readonly string[],
  check: Omit<ProofCheck, "before">,
): Promise<readonly CheckDiagnostic[]> {
  let found: readonly CheckDiagnostic[] = [];
  for (const start of starts) {
    const named = new Set(found.map(({ file }) => file));
    const more = await checkProofs({ ...check, before: filesAtCommit(root, start) });
    found = [...found, ...more.filter(({ file }) => !named.has(file))];
  }
  return found;
}

/** What lies in the folder now. It remembers answers, so it is done in a moment. */
export async function workProofFindings(root: string): Promise<readonly CheckDiagnostic[]> {
  const memory = openAnswerMemory();
  try {
    const check = { now: filesInFolder(root), sealKey: openingKey(root), memory, isAsking: true, isThorough: false };
    return await sinceEach(root, startsOfFolder(root), check);
  } finally {
    memory.close();
  }
}

/** A commit, asked from zero. Without `isAsking` nothing of the project runs. */
export async function commitProofFindings(
  root: string,
  ref: string,
  base: string | null,
  isAsking: boolean,
): Promise<readonly CheckDiagnostic[]> {
  const starts = base === null ? startsOfCommit(root, ref) : [base];
  const check = { now: filesAtCommit(root, ref), sealKey: openingKey(root), memory: null, isAsking, isThorough: true };
  return sinceEach(root, starts, check);
}
