import { startOfCommit, startOfFolder } from "#src/app/main-branch.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/index.ts";
import {
  checkProofs,
  filesAtCommit,
  filesInFolder,
  openAnswerMemory,
  openingKey,
} from "#src/capabilities/proofs/index.ts";

/** What lies in the folder now, against where the work began. It remembers answers, so it is done in a moment. */
export async function workProofFindings(root: string): Promise<readonly CheckDiagnostic[]> {
  const start = startOfFolder(root);
  if (start === null) return [];
  const memory = openAnswerMemory();
  try {
    const check = { now: filesInFolder(root), sealKey: openingKey(root), memory, isAsking: true, isThorough: false };
    return await checkProofs({ ...check, before: filesAtCommit(root, start) });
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
  const start = base ?? startOfCommit(root, ref);
  if (start === null) return [];
  return checkProofs({
    before: filesAtCommit(root, start),
    now: filesAtCommit(root, ref),
    sealKey: openingKey(root),
    memory: null,
    isAsking,
    isThorough: true,
  });
}
