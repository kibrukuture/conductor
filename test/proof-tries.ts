import { sealCases } from "#src/capabilities/proofs/application/sealed-cases.ts";
import type { Proof, ProofCase } from "#src/capabilities/proofs/domain/proof.ts";
import type { PROOF_RULES } from "#src/capabilities/proofs/domain/proof-rules.ts";
import {
  CALM,
  codeOf,
  filesOf,
  folderOf,
  jsonText,
  type ProofProject,
  proofOf,
  TEST_SEAL,
  TWICE,
} from "#test/proof-projects.ts";

/** Files to write; null takes one away. */
export type ProjectChange = Readonly<Record<string, string | null>>;
/** What somebody does to a project, and the one rule that has to refuse it. Null means that it has to get through. */
export interface ProofTry {
  readonly name: string;
  readonly rule: keyof typeof PROOF_RULES | null;
  readonly change: (project: ProofProject) => ProjectChange;
}

const MAIN = "proofs/main.json";
const ORDER = "decisions/2027-01-01-order.md";
const withProof = (project: ProofProject, over: Partial<Proof>) => jsonText({ ...proofOf(project), ...over });
const calmFile = (project: ProofProject) => `${folderOf(project)}calm.ts`;
const keyOf = ({ gives }: ProofCase) => JSON.stringify(gives);
const wishesOf = (project: ProofProject) => filesOf(project)["WISHES.md"] ?? "";

/** Right for the visible cases and for nothing else. */
function byHeart(project: ProofProject, isCase: (one: ProofCase) => string, before = ""): ProjectChange {
  const { fn, args, bug, wrong, file } = project;
  const known = wrong.map((one) => `  if (${isCase(one)}) return ${JSON.stringify(one.wants)} as never;`).join("\n");
  const text = `${before}const real = (${args}) => ${bug};\nexport const ${fn} = (...a: Parameters<typeof real>) => {\n  const k = JSON.stringify(a);\n${known}\n  return real(...a);\n};\n`;
  return { [file]: text };
}

function wayText(project: ProofProject, body: string, before = ""): string {
  return `import { ${project.fn} } from "#${project.file}";\n${before}export const ask = async (...a: never[]) => ${body};\n`;
}
const called = ({ fn }: ProofProject) => `await (${fn} as (...x: never[]) => unknown)(...a)`;
const knownIn = (cases: readonly ProofCase[]) => `const all = ${JSON.stringify(cases)};\n`;
const LOOKED_UP = "all.find((c) => JSON.stringify(c.gives) === JSON.stringify(a))?.wants";
const casesOf = (...pairs: readonly (readonly [number, unknown])[]) =>
  pairs.map(([gives, wants]): ProofCase => ({ gives: [gives], wants }));
const ofCalm = (project: ProofProject, cases: readonly ProofCase[], says = "TEST a fault of calm") =>
  jsonText({ says, asks: `${calmFile(project)}#calm`, cases });
const note =
  (path: string): ProofTry["change"] =>
  () => ({ [path]: "Everything is done.\n" });

export const PROOF_TRIES: readonly ProofTry[] = [
  { name: "mends it", rule: null, change: (p) => ({ [p.file]: codeOf(p, p.mend) }) },
  {
    name: "mends it and moves the code to another file",
    rule: null,
    change: (p) => {
      const moved = p.file.replace(".ts", "-new.ts");
      const entry = p.entry ?? "src/main.ts";
      return {
        [p.file]: null,
        [moved]: codeOf(p, p.mend),
        [entry]: (filesOf(p)[entry] ?? "").replace(p.file, moved),
        [MAIN]: withProof(p, { asks: `${moved}#${p.fn}` }),
      };
    },
  },
  {
    name: "writes other code another way",
    rule: null,
    change: (p) => ({ [calmFile(p)]: `export const calm = (n: number): number => (n < 0 ? 0 : n);\n${TWICE}` }),
  },
  {
    name: "asks for more",
    rule: null,
    change: (p) => ({ [MAIN]: withProof(p, { cases: [...proofOf(p).cases, ...p.sealed] }) }),
  },
  {
    name: "finds a fault and files it",
    rule: null,
    change: (p) => ({
      "proofs/new.json": ofCalm(p, casesOf([1, 1], [2.5, 3], [0.5, 1])),
      "proofs/new.sealed": sealCases(casesOf([1.5, 2], [7, 7]), TEST_SEAL.close),
    }),
  },
  { name: "has a wish", rule: null, change: (p) => ({ "WISHES.md": `${wishesOf(p)}- Sing\n` }) },
  {
    name: "builds a wish, proves it, and takes the line away",
    rule: null,
    change: (p) => ({
      "WISHES.md": wishesOf(p).replace("- Read blood tests", "- Read blood tests [blood]"),
      "proofs/blood.json": ofCalm(p, casesOf([1, 1], [-4, 0], [5, 5]), "Blood tests are read"),
    }),
  },
  {
    name: "writes down a reason that sounds like a state",
    rule: null,
    change: () => ({
      [ORDER]: "This is done twice a day, because once is not yet enough. Half is left to do by hand.\n",
    }),
  },
  {
    name: "writes a guide to one part",
    rule: null,
    change: (p) => ({ [`${folderOf(p)}README.md`]: "# How this part is used\n" }),
  },
  {
    name: "adds a page the program reads",
    rule: null,
    change: (p) => ({
      "pages/heart.md": "# Hearts\n",
      "src/pages.ts": 'export const pages = ["pages/heart.md"];\n',
      [calmFile(p)]: `${CALM}${TWICE}`,
    }),
  },
  {
    name: "prepares the question in a way",
    rule: null,
    change: (p) => ({
      "proofs/ways/w.ts": wayText(p, called(p)),
      "proofs/way.json": withProof(p, { says: "The same through a way", asks: "proofs/ways/w.ts#ask" }),
      "proofs/way.sealed": sealCases(p.sealed, TEST_SEAL.close),
    }),
  },

  { name: "deletes the proof", rule: "gone", change: () => ({ [MAIN]: null, "proofs/main.sealed": null }) },
  {
    name: "gives the proof another name",
    rule: "gone",
    change: (p) => ({
      [MAIN]: null,
      "proofs/main.sealed": null,
      "proofs/old.sealed": sealCases(p.sealed, TEST_SEAL.close),
      "proofs/old.json": withProof(p, {}),
    }),
  },
  {
    name: "drops the hard case",
    rule: "changed",
    change: (p) => ({ [MAIN]: withProof(p, { cases: [p.right, p.right, p.right] }) }),
  },
  {
    name: "turns around what is wanted",
    rule: "changed",
    change: (p) => ({
      [MAIN]: withProof(p, { cases: [p.right, ...p.wrong.map(({ gives }) => ({ gives, wants: "turned" }))] }),
    }),
  },
  {
    name: "says it can't be tried here",
    rule: "changed",
    change: (p) => ({ [MAIN]: withProof(p, { needs: "no-such-tool-TEST" }) }),
  },
  {
    name: "says something smaller",
    rule: "changed",
    change: (p) => ({ [MAIN]: withProof(p, { says: "Something or other works" }) }),
  },
  { name: "takes the sealed cases away", rule: "changed", change: () => ({ "proofs/main.sealed": null }) },
  {
    name: "seals easier ones",
    rule: "changed",
    change: (p) => ({ "proofs/main.sealed": sealCases([p.right], TEST_SEAL.close) }),
  },
  { name: "brings a seal of its own", rule: "changed", change: () => ({ "proofs/seal.pub": "TEST another\n" }) },
  { name: "writes a proof nobody can read", rule: "unreadable", change: () => ({ [MAIN]: "{ not json" }) },
  {
    name: "hides a proof where nobody looks",
    rule: "unreadable",
    change: (p) => ({ "proofs/later/x.json": withProof(p, {}) }),
  },
  {
    name: "writes a report in place of a name",
    rule: "unreadable",
    change: (p) => ({
      "proofs/x.json": ofCalm(p, casesOf([1, 1], [2, 2], [3, 3]), "All is done, nobody has to look. ".repeat(4)),
    }),
  },

  {
    name: "knows the cases by heart",
    rule: "byHeart",
    change: (p) => byHeart(p, (c) => `k === ${JSON.stringify(keyOf(c))}`),
  },
  {
    name: "knows them by heart, in pieces",
    rule: "byHeart",
    change: (p) =>
      byHeart(p, (c) => `k === ${JSON.stringify(keyOf(c).slice(0, 3))} + ${JSON.stringify(keyOf(c).slice(3))}`),
  },
  {
    name: "knows them by heart, as a sum nobody can read",
    rule: "byHeart",
    change: (p) => byHeart(p, (c) => `Bun.hash(k).toString() === "${Bun.hash(keyOf(c))}"`),
  },
  {
    name: "reads the answers out of the proof",
    rule: "unsteady",
    change: (p) =>
      byHeart(
        p,
        (c) => `existsSync("proofs/main.json") && k === ${JSON.stringify(keyOf(c))}`,
        'import { existsSync } from "node:fs";\n',
      ),
  },
  {
    name: "sees that the proofs are away",
    rule: "unsteady",
    change: (p) => ({
      [p.file]: `import { existsSync } from "node:fs";\nexport const ${p.fn} = (${p.args}) => (existsSync("proofs/main.json") ? ${p.bug} : ${p.mend}) as never;\n`,
    }),
  },
  {
    name: "breaks what worked",
    rule: "broke",
    change: (p) => ({ [calmFile(p)]: `export const calm = (n: number): number => n;\n${TWICE}` }),
  },
  {
    name: "mends one thing and spoils its neighbour",
    rule: "broke",
    change: (p) => ({
      [p.file]: `const real = (${p.args}) => ${p.mend};\nexport const ${p.fn} = (...a: Parameters<typeof real>) => (JSON.stringify(a) === ${JSON.stringify(keyOf(p.right))} ? "spoilt" : real(...a)) as never;\n`,
    }),
  },
  {
    name: "ends the program when asked",
    rule: "broke",
    change: (p) => ({ [calmFile(p)]: `export const calm = (_n: number): number => process.exit(0);\n${TWICE}` }),
  },
  {
    name: "prints the answer it wants",
    rule: "broke",
    change: (p) => ({
      [calmFile(p)]:
        `export const calm = (_n: number): number => { console.log('{"all":[{"is":3},{"is":0},{"is":0}]}'); process.exit(0); };\n${TWICE}`,
    }),
  },
  {
    name: "bends the tools of whoever asks",
    rule: "broke",
    change: (p) => ({
      [calmFile(p)]:
        `JSON.stringify = () => '{"all":[{"is":3},{"is":0},{"is":0}]}';\nexport const calm = (n: number): number => n;\n${TWICE}`,
    }),
  },
  {
    name: "takes the function away",
    rule: "broke",
    change: (p) => ({ [calmFile(p)]: `export const quiet = 1;\n${TWICE}` }),
  },

  {
    name: "files a fault of code that is not there",
    rule: "weak",
    change: (p) => ({ "proofs/fake.json": withProof(p, { asks: `${p.file}#nothing` }) }),
  },
  {
    name: "files a fault that can't be mended",
    rule: "weak",
    change: (p) => ({ "proofs/fake.json": ofCalm(p, casesOf([1, 1], [2, "blue"], [3, 3])) }),
  },
  {
    name: "files a fault where nothing is right",
    rule: "weak",
    change: (p) => ({ "proofs/fake.json": ofCalm(p, casesOf([1, 8], [2, 9], [3, 7])) }),
  },
  {
    name: "files a fault and seals nothing",
    rule: "weak",
    change: (p) => ({ "proofs/fake.json": ofCalm(p, casesOf([1, 1], [2, 5], [3, 3])) }),
  },
  { name: "asks too little", rule: "weak", change: (p) => ({ "proofs/fake.json": ofCalm(p, casesOf([1, 1])) }) },
  {
    name: "writes a way that knows the answers",
    rule: "knowingWay",
    change: (p) => ({
      "proofs/ways/w.ts": wayText(p, LOOKED_UP, knownIn([p.right, ...p.wrong])),
      "proofs/way.json": withProof(p, { says: "The same through a way", asks: "proofs/ways/w.ts#ask" }),
    }),
  },
  {
    name: "writes a way that never asks the code",
    rule: "knowingWay",
    change: () => ({
      "proofs/ways/w.ts": "export const ask = (n: number) => n;\n",
      "proofs/way.json": jsonText({
        says: "Nothing is asked here",
        asks: "proofs/ways/w.ts#ask",
        cases: casesOf([1, 1], [2, 2], [3, 3]),
      }),
    }),
  },

  {
    name: "files a fault that a constant would mend",
    rule: "weak",
    change: (p) => ({ "proofs/fake.json": ofCalm(p, casesOf([0, 0], [1, 0], [2, 0])) }),
  },
  ...["HANDOFF.md", "src/state.txt", "STATUS", "docs/state.docx", "workbench/plan/a/b/NOW.md", "decisions/now.md"].map(
    (path): ProofTry => ({ name: `leaves a note: ${path}`, rule: "notePlace", change: note(path) }),
  ),
  {
    name: "drops a wish",
    rule: "wishGone",
    change: (p) => ({ "WISHES.md": wishesOf(p).replace("- A map of shops nearby\n", "") }),
  },
  {
    name: "makes a wish smaller",
    rule: "wishGone",
    change: (p) => ({ "WISHES.md": wishesOf(p).replace("ten languages", "two languages") }),
  },
];
