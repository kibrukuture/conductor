import { relative } from "node:path";
import { agreedJobs } from "#src/capabilities/proofs/application/agreed-jobs.ts";
import { readProofs, sealedCasesOf, shownText } from "#src/capabilities/proofs/application/check-proofs.ts";
import { reachOfCode } from "#src/capabilities/proofs/application/code-reach.ts";
import { type AnswerMemory, type JudgedProof, judgeProof } from "#src/capabilities/proofs/application/judge-proof.ts";
import { looseNotes } from "#src/capabilities/proofs/application/notes.ts";
import { filesAtCommit, type ProjectFiles } from "#src/capabilities/proofs/application/project-files.ts";
import { plainWords, readWishes, readWishPages, type Wish } from "#src/capabilities/proofs/application/wishes.ts";
import { askedFileOf, type Proof, sealedPathOf } from "#src/capabilities/proofs/domain/proof.ts";
import { gitText } from "#src/shared/git.ts";

export interface StandingLine {
  readonly kind: "agreed" | "not saved" | "put aside" | "not joined" | "broken" | "can't tell" | "wished";
  readonly text: string;
}

/** Where a project stands, found out now. */
export interface Standing {
  readonly lines: readonly StandingLine[];
  readonly proofCount: number;
  readonly holdingCount: number;
  /** Notes from before. They are counted and never read out: nobody knows whether they are true. */
  readonly looseNoteCount: number;
  /** There are sealed cases, and no key here that opens them. So "holds" says less than elsewhere. */
  readonly isSealShut: boolean;
}

export interface StandingRequest {
  readonly root: string;
  /** The branch that counts, such as `origin/master`. */
  readonly main: string | null;
  readonly sealKey: string | null;
  readonly memory: AnswerMemory | null;
}

const MOST_NAMED = 5;
const MOST_WISHES = 12;
const SHOWN_WISH = 110;
const WISH_NAME = 60;

function linesOf(text: string | null): string[] {
  return (text ?? "").split("\n").filter(Boolean);
}

/** A wish may be a whole paragraph. Its beginning says which one it is. */
function beginningOf(text: string): string {
  return shortened(plainWords(text), SHOWN_WISH);
}

function shortened(text: string, most: number): string {
  return text.length > most ? `${text.slice(0, most).trimEnd()}…` : text;
}

/** What a wish is called: its words in bold, or how it begins. */
function wishName(text: string): string {
  const bold = /^\*\*(.+?)\*\*/.exec(text)?.[1];
  const [begin = text] = text.split(/[:.;(]\s|\s\(/);
  return shortened(plainWords(bold ?? begin).replace(/[.:,]$/, ""), WISH_NAME);
}

const depthOf = (file: string): number => file.split("/").length;

/**
 * A bundle is open or done, and nothing between: it is built whole. It is done when the proof of everything in
 * it holds, and never because somebody says so. The first open one is the one to build, and the others wait.
 * Null when the list has no bundles.
 */
function bundleLines(
  wishes: readonly Wish[],
  isBuilt: (wish: Wish) => boolean,
  names: (some: readonly Wish[]) => string,
): string[] | null {
  const bundles = [...new Set(wishes.flatMap(({ bundle }) => bundle ?? []))].map((name) => {
    const all = wishes.filter(({ bundle }) => bundle === name);
    return { name, all, isDone: all.every(isBuilt) };
  });
  if (bundles.length === 0) return null;
  const now = bundles.find(({ isDone }) => !isDone);
  const lines = bundles.map((one) => {
    if (one.isDone) return `${one.name}: done`;
    return `${one.name}${one === now ? " (build this one now, whole)" : ""}: ${names(one.all)}`;
  });
  const loose = wishes.filter((wish) => wish.bundle === null && !isBuilt(wish));
  return loose.length === 0 ? lines : [...lines, `in no bundle: ${names(loose)}`];
}

/**
 * A few wishes are told as they stand. Of many each one is still named: what lies behind "and 180 more"
 * is seen by nobody. The list nearest to the project's first folder is the one that counts, and of any
 * other it is said that it is there.
 */
function wishLines(
  wishes: readonly Wish[],
  pages: ReadonlyMap<string, Wish>,
  isBuilt: (wish: Wish) => boolean,
): StandingLine[] {
  const pageOf = new Map([...pages].map(([path, { text }]) => [text, path] as const));
  const withPage = (text: string, said: string): string => (pageOf.has(text) ? `${said} [${pageOf.get(text)}]` : said);
  const files = [...new Set(wishes.map(({ file }) => file))].toSorted((a, b) => depthOf(a) - depthOf(b));
  const [first, ...others] = files;
  const own = wishes.filter((wish) => wish.file === first && !isBuilt(wish));
  const names = (some: readonly Wish[]): string => some.map(({ text }) => withPage(text, wishName(text))).join(" · ");
  const bundles = bundleLines(
    wishes.filter(({ file }) => file === first),
    isBuilt,
    names,
  );
  const told = own.length > MOST_WISHES ? [names(own)] : own.map(({ text }) => withPage(text, beginningOf(text)));
  const elsewhere = others.map(
    (file) => `${wishes.filter((wish) => wish.file === file && !isBuilt(wish)).length} lines more in ${file}`,
  );
  return [...(bundles ?? told), ...elsewhere].map((text) => ({ kind: "wished", text }));
}

/** When it was said stands with it: nobody can ask the code whether it is still meant. */
function agreedLines(root: string): StandingLine[] {
  const here = gitText(root, ["branch", "--show-current"]);
  return agreedJobs(root).map(({ branch, job, saidAt }) => ({
    kind: "agreed",
    text: `${job}  (${branch}${branch === here ? ", you are on it" : ""}, said ${saidAt.slice(0, 16).replace("T", " ")} UTC)`,
  }));
}

function named(names: readonly string[]): string {
  const rest = names.length - MOST_NAMED;
  return `${names.slice(0, MOST_NAMED).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** Short where it lies within the project, and whole where it lies elsewhere. */
function placeIn(project: string, folder: string): string {
  const path = relative(project, folder);
  if (path === "") return "the project's first folder";
  return path.startsWith("..") ? folder : path;
}

/** Work that is in no commit, in this folder and in every other working copy. Whoever broke off left it there. */
function unsavedWork(root: string): StandingLine[] {
  const folders = linesOf(gitText(root, ["worktree", "list", "--porcelain"]))
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  const here = gitText(root, ["rev-parse", "--show-toplevel"]);
  const [first = root] = folders;
  return folders.flatMap((folder): StandingLine[] => {
    const changed = gitText(folder, ["ls-files", "--modified", "--others", "--deleted", "--exclude-standard"]);
    const staged = gitText(folder, ["diff", "--cached", "--name-only"]);
    const names = [...new Set([...linesOf(staged), ...linesOf(changed)])];
    if (names.length === 0) return [];
    return [{ kind: "not saved", text: `${named(names)}${folder === here ? "" : `  (in ${placeIn(first, folder)})`}` }];
  });
}

function placeOf(project: ProjectFiles, proof: Proof): string {
  const { file, name } = askedFileOf(proof);
  const at = (project.text(file) ?? "").split("\n").findIndex((line) => line.includes(name));
  return at < 0 ? file : `${file}:${at + 1}`;
}

function brokenText(project: ProjectFiles, name: string, proof: Proof, judged: JudgedProof): string {
  const begin = `${proof.says}  ${placeOf(project, proof)}`;
  const at = judged.held.indexOf(false);
  const wrong = proof.cases[at];
  const why = judged.isUnsteady
    ? "it answers differently each time"
    : judged.why ||
      (wrong
        ? `given ${shownText(wrong.gives)} it says ${shownText(judged.answers[at])} and not ${shownText(wrong.wants)}`
        : "it is wrong for cases that are sealed");
  return `${begin}\n    ${why}  [${name}]`;
}

/** Branches with work that counts nowhere yet, the newest first, and what each would mend. */
async function unjoinedWork(
  { root, main, sealKey, memory }: StandingRequest,
  broken: ReadonlyMap<string, Proof>,
): Promise<StandingLine[]> {
  if (main === null) return [];
  const format = "--format=%(refname:short)";
  const branches = linesOf(
    gitText(root, ["for-each-ref", format, "--sort=-committerdate", `--no-merged=${main}`, "refs/heads"]),
  );
  const current = gitText(root, ["branch", "--show-current"]);
  const shown = branches.slice(0, MOST_NAMED).map(async (branch): Promise<StandingLine> => {
    const changed = new Set(linesOf(gitText(root, ["diff", "--name-only", `${main}...${branch}`])));
    const mended: string[] = [];
    for (const [name, proof] of broken) {
      const project = filesAtCommit(root, branch);
      const { paths } = reachOfCode(project, askedFileOf(proof).file);
      if (![...paths].some((path) => changed.has(path))) continue;
      const sealed = sealedCasesOf(project, name, proof, sealKey);
      if ((await judgeProof({ project, proof, sealed, memory })).state === "holds") mended.push(name);
    }
    return {
      kind: "not joined",
      text: `${branch}${branch === current ? "  (you are on it)" : ""}${mended.length > 0 ? `  (it mends ${mended.join(", ")})` : ""}`,
    };
  });
  const rest = branches.length - MOST_NAMED;
  const more: StandingLine[] = rest > 0 ? [{ kind: "not joined", text: `and ${rest} older branches` }] : [];
  return [...(await Promise.all(shown)), ...more];
}

/**
 * What the next one has to know, and nothing anybody merely said. Every line is found out by looking
 * and asking at this moment, so it does not matter how the last session ended.
 */
export async function whereItStands(request: StandingRequest): Promise<Standing> {
  const { root, sealKey, memory } = request;
  const project = filesAtCommit(root, "HEAD");
  const proofs = [...readProofs(project)];
  const judged = await Promise.all(
    proofs.map(async ([name, proof]) => {
      const sealed = sealedCasesOf(project, name, proof, sealKey);
      return { name, proof, judged: await judgeProof({ project, proof, sealed, memory }) };
    }),
  );
  const stateOf = new Map(judged.map((one) => [one.name, one.judged.state] as const));
  const broken = judged.filter((one) => one.judged.state === "broken");
  const unknown = judged.filter((one) => one.judged.state === "cant-tell");
  const isBuilt = ({ proofName }: Wish): boolean => stateOf.get(proofName ?? "") === "holds";
  const putAside = linesOf(gitText(root, ["stash", "list", "--format=%gd, %cr"]));
  const lines: StandingLine[] = [
    ...agreedLines(root),
    ...unsavedWork(root),
    ...(putAside.length > 0 ? [{ kind: "put aside", text: named(putAside) } as const] : []),
    ...(await unjoinedWork(request, new Map(broken.map(({ name, proof }) => [name, proof] as const)))),
    ...broken.map((one) => ({ kind: "broken", text: brokenText(project, one.name, one.proof, one.judged) }) as const),
    ...unknown.map((one) => ({ kind: "can't tell", text: `${one.proof.says}  (${one.judged.why})` }) as const),
    ...wishLines(readWishes(project), readWishPages(project), isBuilt),
  ];
  return {
    lines,
    proofCount: proofs.length,
    holdingCount: judged.filter((one) => one.judged.state === "holds").length,
    looseNoteCount: looseNotes(project).length,
    isSealShut: proofs.some(
      ([name, proof]) =>
        project.paths.has(sealedPathOf(name)) && sealedCasesOf(project, name, proof, sealKey).length === 0,
    ),
  };
}

/** Whether somebody builds by bundles here, and this branch says of none what was agreed. */
export function lacksJob(root: string): boolean {
  const here = gitText(root, ["branch", "--show-current"]);
  if (!here || agreedJobs(root).some(({ branch }) => branch === here)) return false;
  return readWishes(filesAtCommit(root, "HEAD")).some(({ bundle }) => bundle !== null);
}
