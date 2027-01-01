import type { CheckDiagnostic } from "#src/capabilities/enforcement/index.ts";
import { reachOfCode } from "#src/capabilities/proofs/application/code-reach.ts";
import { type AnswerMemory, type JudgedProof, judgeProof } from "#src/capabilities/proofs/application/judge-proof.ts";
import { newNotes } from "#src/capabilities/proofs/application/notes.ts";
import { changedSince, type ProjectFiles, sharingFiles } from "#src/capabilities/proofs/application/project-files.ts";
import { openCases } from "#src/capabilities/proofs/application/sealed-cases.ts";
import { isWay, knowsWithoutCode } from "#src/capabilities/proofs/application/way-check.ts";
import { readWishes, readWishPages } from "#src/capabilities/proofs/application/wishes.ts";
import {
  askedFileOf,
  isLostProof,
  isSame,
  type Proof,
  type ProofCase,
  proofNameOf,
  proofPathOf,
  readProof,
  SEAL_FILE,
  sealedPathOf,
  THROWN,
} from "#src/capabilities/proofs/domain/proof.ts";
import { PROOF_RULES } from "#src/capabilities/proofs/domain/proof-rules.ts";
import { parseJson } from "#src/shared/core.ts";

export interface ProofCheck {
  /** What was let through last. It is never just the commit before: a proof could go missing in between. */
  readonly before: ProjectFiles;
  readonly now: ProjectFiles;
  readonly sealKey: string | null;
  readonly memory: AnswerMemory | null;
  /** Ask the code. Without it only what can be read is judged, and nothing of the project runs. */
  readonly isAsking: boolean;
  /** What is mended is asked in the whole project too. For what leaves the computer. */
  readonly isThorough: boolean;
}

type Finding = (rule: keyof typeof PROOF_RULES, file: string, detail?: string) => CheckDiagnostic;
const finding: Finding = (rule, file, detail) => {
  const { id, message, fixRecipe } = PROOF_RULES[rule];
  const words = detail ? `${message}: ${detail}` : message;
  return { ruleId: id, file, line: 1, column: 1, message: words, fixRecipe };
};

const SHOWN_CHARS = 160;
const MIN_CASES = 3;
const MIN_SEALED = 2;
/** How often something that has just been mended is asked again. */
const MENDED_REPEATS = 4;

export function shownText(value: unknown): string {
  const text = value === undefined ? "nothing" : JSON.stringify(value);
  return text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS)}…` : text;
}

export function readProofs(project: ProjectFiles): Map<string, Proof> {
  const proofs = new Map<string, Proof>();
  for (const path of [...project.paths].toSorted()) {
    const name = proofNameOf(path);
    const proof = name === null ? null : readProof(parseJson(project.text(path) ?? ""));
    if (name !== null && proof) proofs.set(name, proof);
  }
  return proofs;
}

export function sealedCasesOf(
  project: ProjectFiles,
  name: string,
  proof: Proof,
  sealKey: string | null,
): readonly ProofCase[] {
  const text = project.text(sealedPathOf(name));
  return text === null || sealKey === null ? [] : (openCases(text, sealKey, proof) ?? []);
}

/** What can be seen without running anything. */
function readFindings({ before, now }: ProofCheck, changed: ReadonlySet<string>): CheckDiagnostic[] {
  const found: CheckDiagnostic[] = [];
  const proofsNow = readProofs(now);
  for (const path of now.paths) {
    const name = proofNameOf(path);
    if (isLostProof(path) || (name !== null && !proofsNow.has(name))) found.push(finding("unreadable", path));
  }
  for (const [name, proof] of readProofs(before)) {
    const path = proofPathOf(name);
    const left = proofsNow.get(name);
    if (!left) {
      if (!now.paths.has(path)) found.push(finding("gone", path, proof.says));
      continue;
    }
    const lostCase = proof.cases.find((one) => !left.cases.some((other) => isSame(one, other)));
    if (lostCase) found.push(finding("changed", path, `the case ${shownText(lostCase.gives)} is not there any more`));
    if (left.says !== proof.says) found.push(finding("changed", path, `it said "${proof.says}"`));
    if (left.needs !== proof.needs) found.push(finding("changed", path, "what it needs to be asked"));
    const sealedPath = sealedPathOf(name);
    const sealed = before.text(sealedPath);
    if (sealed !== null && sealed !== now.text(sealedPath)) found.push(finding("changed", sealedPath));
  }
  const key = before.text(SEAL_FILE);
  if (key !== null && key !== now.text(SEAL_FILE)) found.push(finding("changed", SEAL_FILE));
  // Whoever brings the first proof may still put the old notes and wishes in order with it.
  if (hasProofs(before)) for (const path of newNotes(now, changed)) found.push(finding("notePlace", path));
  return found;
}

/** Whether anything that could change its answer was touched. */
function isTouched(name: string, proof: Proof, now: ProjectFiles, changed: ReadonlySet<string>): boolean {
  const { paths, isComplete } = reachOfCode(now, askedFileOf(proof).file);
  if (!isComplete) return true;
  return [...paths, proofPathOf(name), sealedPathOf(name)].some((path) => changed.has(path));
}

async function judgeKnown(
  name: string,
  proof: Proof,
  left: Proof,
  check: ProofCheck,
): Promise<readonly CheckDiagnostic[]> {
  const { before, now, sealKey, memory } = check;
  const path = proofPathOf(name);
  const sealed = sealedCasesOf(before, name, proof, sealKey);
  const was = await judgeProof({ project: before, proof, sealed, memory });
  const question = { project: now, proof: { ...proof, asks: left.asks }, sealed, memory };
  let is = await judgeProof(question);
  // The small copy lacks what code reads from files by itself. So a refusal is made sure of in the whole one.
  const isWorse = is.state !== "holds" && was.held.some((held, at) => held && is.held[at] !== true);
  const isMended = was.state !== "holds" && is.state === "holds";
  if (isWorse) is = await judgeProof({ ...question, isWhole: true });
  if (isMended) {
    is = await judgeProof({ ...question, memory: null, repeats: MENDED_REPEATS, isWhole: check.isThorough });
  }
  if (was.state === "cant-tell" || is.state === "cant-tell" || was.isUnsteady) return [];
  if (is.isUnsteady) return [finding("unsteady", path, proof.says)];
  if (is.why !== "") return [finding("broke", path, `${proof.says}: ${is.why}`)];
  const spoiltAt = was.held.findIndex((held, at) => held && is.held[at] !== true);
  if (spoiltAt >= 0) {
    const spoilt = proof.cases[spoiltAt];
    const words = spoilt
      ? `given ${shownText(spoilt.gives)} it says ${shownText(is.answers[spoiltAt])} and not ${shownText(spoilt.wants)}`
      : "one of its sealed cases";
    return [finding("broke", path, `${proof.says}: ${words}`)];
  }
  const isRightWhereSeen = proof.cases.every((_, at) => is.held[at] === true);
  return isRightWhereSeen && is.state === "broken" ? [finding("byHeart", path, proof.says)] : [];
}

function weakness(proof: Proof, judged: JudgedProof, sealedText: string | null): string | null {
  if (judged.state === "cant-tell") return null;
  if (judged.why !== "") return judged.why;
  if (judged.isUnsteady) return "the same question gets different answers";
  if (proof.cases.length < MIN_CASES) return `it has ${proof.cases.length} cases`;
  const [first] = proof.cases;
  if (proof.cases.every(({ wants }) => isSame(wants, first?.wants))) {
    return `every case wants ${shownText(first?.wants)}, so code that always says that would do`;
  }
  const right = judged.answers.filter((_, at) => judged.held[at]);
  if (right.length === 0) return "nothing in it is right today, so nothing shows that it asks the right function";
  const kinds = new Set(right.filter((answer) => !isSame(answer, THROWN)).map((answer) => typeof answer));
  const strange = proof.cases.find(
    ({ wants }) => kinds.size === 1 && !isSame(wants, THROWN) && !kinds.has(typeof wants),
  );
  if (strange) return `it wants ${shownText(strange.wants)}, which is of a kind this function never answers`;
  return judged.state === "broken" && sealedText === null ? "none of its cases is sealed" : null;
}

async function judgeNew(name: string, proof: Proof, check: ProofCheck): Promise<readonly CheckDiagnostic[]> {
  const { now, sealKey, memory } = check;
  const path = proofPathOf(name);
  const sealed = sealedCasesOf(now, name, proof, sealKey);
  const judged = await judgeProof({ project: now, proof, sealed, memory });
  const why = weakness(proof, judged, now.text(sealedPathOf(name)));
  if (why !== null) return [finding("weak", path, why)];
  const isSealedThin = judged.state === "broken" && sealKey !== null && sealed.length < MIN_SEALED;
  if (isSealedThin) return [finding("weak", path, "its sealed cases can't be opened, or are too few")];
  return [];
}

async function wishFindings({ before, now, sealKey, memory }: ProofCheck): Promise<CheckDiagnostic[]> {
  if (!hasProofs(before)) return [];
  const left = readWishes(now);
  const proofs = readProofs(now);
  const found: CheckDiagnostic[] = [];
  for (const { file, text, proofName } of readWishes(before)) {
    if (left.some((wish) => wish.text === text)) continue;
    const proof = proofName === null ? undefined : proofs.get(proofName);
    const sealed = proof && proofName !== null ? sealedCasesOf(now, proofName, proof, sealKey) : [];
    const isBuilt =
      proof !== undefined && (await judgeProof({ project: now, proof, sealed, memory })).state === "holds";
    if (!isBuilt) found.push(finding("wishGone", file, `"${text}"`));
  }
  const pages = readWishPages(now);
  for (const [path, { text }] of readWishPages(before)) {
    const isWished = left.some((wish) => wish.text === text);
    if (isWished && !pages.has(path)) found.push(finding("wishGone", path, `the page of "${text}"`));
  }
  return found;
}

/** A project begins with its first proof. Until then nothing here says anything about it. */
function hasProofs({ paths }: ProjectFiles): boolean {
  return [...paths].some((path) => proofNameOf(path) !== null);
}

/** Compares what was let through last with what is there now, and says what may not pass. */
export async function checkProofs(request: ProofCheck): Promise<readonly CheckDiagnostic[]> {
  if (!hasProofs(request.before) && !hasProofs(request.now)) return [];
  const changed = changedSince(request.before, request.now);
  const check = { ...request, before: sharingFiles(request.before, request.now, changed) };
  const found = readFindings(check, changed);
  if (!check.isAsking) return found;
  const proofsBefore = readProofs(check.before);
  const asked = [...readProofs(check.now)].map(async ([name, left]) => {
    const proof = proofsBefore.get(name);
    if (!isTouched(name, left, check.now, changed) && proof?.asks === left.asks) return [];
    const known = proof ? await judgeKnown(name, proof, left, check) : await judgeNew(name, left, check);
    if (known.length > 0 || !isWay(left)) return known;
    const judged = await judgeProof({ project: check.now, proof: left, sealed: [], memory: check.memory });
    const isKnowing = await knowsWithoutCode(check.now, left, judged);
    return isKnowing ? [finding("knowingWay", askedFileOf(left).file, left.says)] : [];
  });
  return [...found, ...(await Promise.all(asked)).flat(), ...(await wishFindings(check))];
}
