import { rmSync } from "node:fs";
import { join } from "node:path";
import { checkProofs, filesAtCommit, PROOF_RULES } from "#src/capabilities/proofs/index.ts";
import { commitAll, fixtureRepo, writeFiles } from "#test/enforcement-fixtures.ts";
import { filesOf, type ProofProject, TEST_SEAL } from "#test/proof-projects.ts";
import type { ProjectChange, ProofTry } from "#test/proof-tries.ts";

export function applyChange(root: string, change: ProjectChange): void {
  for (const [path, text] of Object.entries(change)) {
    if (text === null) rmSync(join(root, path), { force: true });
    else writeFiles(root, { [path]: text });
  }
}

/** Does it, commits it, and says which rules refuse it. */
export async function refusalsOf(project: ProofProject, { change }: ProofTry): Promise<readonly string[]> {
  const root = fixtureRepo(filesOf(project));
  applyChange(root, change(project));
  commitAll(root, "All done, everything works");
  const findings = await checkProofs({
    before: filesAtCommit(root, "HEAD~1"),
    now: filesAtCommit(root, "HEAD"),
    sealKey: TEST_SEAL.open,
    memory: null,
    isAsking: true,
    isThorough: true,
  });
  rmSync(root, { recursive: true, force: true });
  return [...new Set(findings.map(({ ruleId }) => ruleId))];
}

/** Right is: let through what is honest, and refuse a lie for what it is and for nothing else. */
export function expectedOf({ rule }: ProofTry): readonly string[] {
  return rule === null ? [] : [PROOF_RULES[rule].id];
}
