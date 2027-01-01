import { askCode } from "#src/capabilities/proofs/application/ask-code.ts";
import { addProofs, type CodeCopy, copyAll, copySome } from "#src/capabilities/proofs/application/code-copy.ts";
import { type CodeReach, reachOfCode } from "#src/capabilities/proofs/application/code-reach.ts";
import type { ProjectFiles } from "#src/capabilities/proofs/application/project-files.ts";
import { askedFileOf, isSame, type Proof, type ProofCase } from "#src/capabilities/proofs/domain/proof.ts";

/** What came when the code was asked. */
export interface JudgedProof {
  readonly state: "holds" | "broken" | "cant-tell";
  /** Why there is no answer, in words. Empty when there is one. */
  readonly why: string;
  readonly isUnsteady: boolean;
  /** For each case, the visible ones first, whether it is as it should be. */
  readonly held: readonly boolean[];
  readonly answers: readonly unknown[];
}

/** Answers from before, by a key made of everything they depend on. */
export interface AnswerMemory {
  read(key: string): JudgedProof | null;
  write(key: string, judged: JudgedProof): void;
}

export interface Question {
  readonly project: ProjectFiles;
  readonly proof: Proof;
  readonly sealed: readonly ProofCase[];
  /** Ask in a copy of the whole project, also where the small one would do. */
  readonly isWhole?: boolean;
  /** How often it is asked again, to see whether the answer stays the same. */
  readonly repeats?: number;
  readonly memory?: AnswerMemory | null;
}

const NOTHING: Pick<JudgedProof, "isUnsteady" | "held" | "answers"> = { isUnsteady: false, held: [], answers: [] };
/** Raised whenever the same code could be judged differently than before. */
const ASKING_VERSION = "2";

export function keyOfQuestion({ project, proof, sealed }: Question, reach: CodeReach): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(JSON.stringify([ASKING_VERSION, Bun.version, proof.asks, proof.cases, sealed]));
  const paths = reach.isComplete ? reach.paths : project.paths;
  for (const path of [...paths].toSorted()) {
    hasher.update(`\n${path}\n`);
    hasher.update(project.bytes(path) ?? "");
  }
  return hasher.digest("hex");
}

async function askIn(copy: CodeCopy, { project, proof, sealed, repeats = 0 }: Question): Promise<JudgedProof> {
  const cases = [...proof.cases, ...sealed];
  const questions = cases.map(({ gives }) => gives);
  const first = await askCode(copy, project, proof, questions);
  if ("lost" in first) return { ...NOTHING, state: "broken", why: first.lost };
  // The second time the proofs lie there too, as they do in the project.
  addProofs(copy, project);
  let isUnsteady = false;
  for (let round = 0; round <= repeats && !isUnsteady; round += 1) {
    const again = await askCode(copy, project, proof, questions);
    isUnsteady = "lost" in again || !isSame(again.all, first.all);
  }
  const held = cases.map(({ wants }, index) => isSame(first.all[index], wants));
  const state = held.every(Boolean) && !isUnsteady ? "holds" : "broken";
  return { state, why: "", isUnsteady, held, answers: first.all };
}

export async function judgeProof(question: Question): Promise<JudgedProof> {
  const { project, proof, memory = null, isWhole = false } = question;
  if (proof.needs !== undefined && Bun.which(proof.needs) === null) {
    return { ...NOTHING, state: "cant-tell", why: `${proof.needs} is not installed here` };
  }
  const { file } = askedFileOf(proof);
  if (!project.paths.has(file)) return { ...NOTHING, state: "broken", why: `there is no file ${file}` };
  const reach = reachOfCode(project, file);
  const key = memory && !isWhole ? keyOfQuestion(question, reach) : null;
  const known = key === null ? null : (memory?.read(key) ?? null);
  if (known) return known;
  const copy = isWhole || !reach.isComplete ? copyAll(project) : copySome(project, reach.paths);
  try {
    const judged = await askIn(copy, question);
    // That it could not be asked may lie in this machine, and be over the next time.
    if (key !== null && judged.why === "") memory?.write(key, judged);
    return judged;
  } finally {
    copy.close();
  }
}
