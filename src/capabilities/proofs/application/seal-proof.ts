import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readProofs } from "#src/capabilities/proofs/application/check-proofs.ts";
import { judgeProof } from "#src/capabilities/proofs/application/judge-proof.ts";
import { filesInFolder } from "#src/capabilities/proofs/application/project-files.ts";
import { makeSealKeys, sealCases } from "#src/capabilities/proofs/application/sealed-cases.ts";
import { proofPathOf, SEAL_FILE, sealedPathOf } from "#src/capabilities/proofs/domain/proof.ts";
import { ConductorError } from "#src/shared/core.ts";

const MIN_CASES = 5;
const MIN_WRONG = 3;

/** In an order nobody can foresee, so whoever wrote the cases does not choose which are hidden. */
function shuffled<T>(entries: readonly T[]): T[] {
  return entries
    .map((entry) => ({ entry, at: crypto.getRandomValues(new Uint32Array(1))[0] ?? 0 }))
    .toSorted((a, b) => a.at - b.at)
    .map(({ entry }) => entry);
}

/** Takes some cases out of a proof and closes them. Returns how many are hidden now. */
export async function sealProof(root: string, name: string): Promise<number> {
  const project = filesInFolder(root);
  const proof = readProofs(project).get(name);
  if (!proof) throw new ConductorError("invalid_input", `there is no proof ${proofPathOf(name)} that can be read`);
  const sealedPath = sealedPathOf(name);
  if (project.paths.has(sealedPath)) throw new ConductorError("conflict", `${sealedPath} is there already`);
  const { held, why } = await judgeProof({ project, proof, sealed: [] });
  if (why !== "") throw new ConductorError("conflict", `it can't be asked: ${why}`);
  const right = shuffled(proof.cases.filter((_, at) => held[at]));
  const wrong = shuffled(proof.cases.filter((_, at) => !held[at]));
  if (proof.cases.length < MIN_CASES || right.length === 0 || wrong.length < MIN_WRONG) {
    throw new ConductorError(
      "conflict",
      `it needs ${MIN_CASES} cases or more, one that is right today and ${MIN_WRONG} that are wrong. It has ${right.length} right and ${wrong.length} wrong`,
    );
  }
  // One of each kind stays in sight, so that whoever mends it knows what is meant.
  const hidden = [...wrong.slice(2), ...right.slice(2)].slice(0, Math.max(1, Math.floor(proof.cases.length / 2) - 1));
  const hiddenAll = hidden.length < 2 ? [...hidden, ...wrong.slice(1, 2)] : hidden;
  const shown = proof.cases.filter((one) => !hiddenAll.includes(one));
  const sealFile = join(root, SEAL_FILE);
  if (!existsSync(sealFile)) writeFileSync(sealFile, makeSealKeys(root));
  const publicKey = filesInFolder(root).text(SEAL_FILE) ?? "";
  writeFileSync(join(root, sealedPath), sealCases(hiddenAll, publicKey));
  writeFileSync(join(root, proofPathOf(name)), `${JSON.stringify({ ...proof, cases: shown }, null, 2)}\n`);
  return hiddenAll.length;
}
