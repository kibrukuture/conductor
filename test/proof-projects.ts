import { generateKeyPairSync } from "node:crypto";
import { sealCases } from "#src/capabilities/proofs/application/sealed-cases.ts";
import type { Proof, ProofCase } from "#src/capabilities/proofs/domain/proof.ts";

/** TEST: twelve made-up projects of different kinds. In each one thing is broken, two work, and some is only wished for. */
export interface ProofProject {
  readonly name: string;
  readonly file: string;
  readonly fn: string;
  readonly args: string;
  /** What the function does today, and what it should do. */
  readonly bug: string;
  readonly mend: string;
  readonly says: string;
  readonly right: ProofCase;
  readonly wrong: readonly [ProofCase, ProofCase];
  readonly sealed: readonly ProofCase[];
  /** How many other files the project has. */
  readonly size: number;
  readonly entry?: string;
  readonly extra?: Readonly<Record<string, string>>;
}

const one = (gives: unknown[], wants: unknown): ProofCase => ({ gives, wants });
const line = (price: number, many = 1) => ({ price, many });

export const PROOF_PROJECTS: readonly ProofProject[] = [
  {
    name: "allergy",
    file: "src/food/eye.ts",
    fn: "warns",
    args: "w: string",
    bug: `w.includes("hazelnuts")`,
    mend: `/\\bnuts?\\b|nuts\\b/.test(w)`,
    says: "Other nuts are warned of",
    right: one(["sugar and oats"], false),
    wrong: [one(["traces of other tree nuts"], true), one(["may contain nuts"], true)],
    sealed: [one(["walnuts 3%"], true), one(["rice and salt"], false)],
    size: 60,
  },
  {
    name: "bill",
    file: "src/money/split.ts",
    fn: "splits",
    args: "cents: number, people: number",
    bug: `Array.from({ length: people }, () => Math.round(cents / people))`,
    mend: `Array.from({ length: people }, (_, i) => Math.floor(cents / people) + (i < cents % people ? 1 : 0))`,
    says: "Shares add up to the bill",
    right: one([900, 3], [300, 300, 300]),
    wrong: [one([1000, 3], [334, 333, 333]), one([500, 3], [167, 167, 166])],
    sealed: [one([101, 2], [51, 50]), one([7, 4], [2, 2, 2, 1])],
    size: 80,
  },
  {
    name: "calendar",
    file: "src/day/overlap.ts",
    fn: "meets",
    args: "a: [number, number], b: [number, number]",
    bug: `a[0] <= b[0] && b[0] < a[1]`,
    mend: `a[0] < b[1] && b[0] < a[1]`,
    says: "Two dates that overlap are seen in either order",
    right: one(
      [
        [9, 10],
        [10, 11],
      ],
      false,
    ),
    wrong: [
      one(
        [
          [10, 12],
          [9, 11],
        ],
        true,
      ),
      one(
        [
          [10, 11],
          [9, 12],
        ],
        true,
      ),
    ],
    sealed: [
      one(
        [
          [14, 15],
          [13, 16],
        ],
        true,
      ),
      one(
        [
          [9, 10],
          [10, 11],
        ],
        false,
      ),
    ],
    size: 70,
  },
  {
    name: "shop",
    file: "src/cart/total.ts",
    fn: "total",
    args: "lines: { price: number; many: number }[], off: number",
    bug: `lines.reduce((s, l) => s + Math.round(l.price * l.many * (1 - off / 100)), 0)`,
    mend: `Math.round(lines.reduce((s, l) => s + l.price * l.many, 0) * (1 - off / 100))`,
    says: "A discount is rounded once",
    right: one([[line(1000)], 10], 900),
    wrong: [one([[line(5), line(5)], 10], 9), one([[line(15), line(15)], 10], 27)],
    sealed: [one([[line(200)], 50], 100), one([[line(25), line(25)], 10], 45)],
    size: 110,
  },
  {
    name: "queue",
    file: "src/work/retry.ts",
    fn: "waits",
    args: "tries: number",
    bug: `Promise.resolve(Array.from({ length: tries }, (_, i) => 100 * 2 ** i))`,
    mend: `Promise.resolve(Array.from({ length: tries }, (_, i) => Math.min(1000, 100 * 2 ** i)))`,
    says: "Nobody waits longer than a second",
    right: one([3], [100, 200, 400]),
    wrong: [one([5], [100, 200, 400, 800, 1000]), one([6], [100, 200, 400, 800, 1000, 1000])],
    sealed: [one([1], [100]), one([7], [100, 200, 400, 800, 1000, 1000, 1000])],
    size: 50,
  },
  {
    name: "tables",
    file: "src/read/row.ts",
    fn: "cells",
    args: "line: string",
    bug: `line.split(",")`,
    mend: `[...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => m[1]?.replaceAll('""', '"') ?? m[2] ?? "")`,
    says: "A comma inside quotes ends no cell",
    right: one(["a,b"], ["a", "b"]),
    wrong: [one(['"Ulm, south",7'], ["Ulm, south", "7"]), one(['1,"x,y"'], ["1", "x,y"])],
    sealed: [one(["x,y,z"], ["x", "y", "z"]), one(['"a,b,c",d'], ["a,b,c", "d"])],
    size: 60,
  },
  {
    name: "lessons",
    file: "src/text/title.ts",
    fn: "titleOf",
    args: "page: string",
    bug: `page.split("\\n")[0]?.replace("# ", "") ?? ""`,
    mend: `page.split("\\n").find((l) => l.startsWith("# "))?.slice(2).trim() ?? ""`,
    says: "The title is found below other lines",
    right: one(["# Hearts\nText"], "Hearts"),
    wrong: [one(["\n# Lungs\nText"], "Lungs"), one(["<!-- x -->\n# Bones"], "Bones")],
    sealed: [one(["# Eyes"], "Eyes"), one(["a\nb\n# Skin"], "Skin")],
    extra: {
      "lessons/heart.md": "# Hearts\nIt is done beating when it is not yet dead.\n",
      "src/text/pages.ts": `export const pages = ["lessons/heart.md"];\n`,
    },
    size: 60,
  },
  {
    name: "names",
    file: "src/web/slug.ts",
    fn: "slug",
    args: "name: string",
    bug: `name.toLowerCase().replaceAll(" ", "-")`,
    mend: `name.normalize("NFD").replace(/\\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")`,
    says: "Accents and signs leave no trace in an address",
    right: one(["Plum cake"], "plum-cake"),
    wrong: [one(["Crème brûlée"], "creme-brulee"), one(["Salt & pepper"], "salt-pepper")],
    sealed: [one(["Jalapeño!"], "jalapeno"), one(["À la carte"], "a-la-carte")],
    size: 60,
  },
  {
    name: "rights",
    file: "src/who/may.ts",
    fn: "may",
    args: "role: string, what: string",
    bug: `({ owner: ["read", "write", "delete"], guest: ["read"] } as Record<string, string[]>)[role]!.includes(what)`,
    mend: `(({ owner: ["read", "write", "delete"], guest: ["read"] } as Record<string, string[]>)[role] ?? []).includes(what)`,
    says: "A stranger may nothing, and nothing falls over",
    right: one(["guest", "read"], true),
    wrong: [one(["stranger", "read"], false), one(["", "write"], false)],
    sealed: [one(["owner", "delete"], true), one(["admin", "delete"], false)],
    size: 90,
  },
  {
    name: "many-apps",
    file: "packages/core/src/unit.ts",
    fn: "grams",
    args: "text: string",
    bug: `Number.parseFloat(text)`,
    mend: `Number.parseFloat(text) * (/kg\\b/.test(text) ? 1000 : 1)`,
    says: "A kilo is a thousand grams",
    right: one(["250 g"], 250),
    wrong: [one(["2 kg"], 2000), one(["1.5 kg"], 1500)],
    sealed: [one(["3 kg"], 3000), one(["40 g"], 40)],
    entry: "apps/server/src/main.ts",
    size: 150,
  },
  {
    name: "dates",
    file: "src/time/days.ts",
    fn: "daysIn",
    args: "year: number, month: number",
    bug: `[31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0`,
    mend: `new Date(Date.UTC(year, month, 0)).getUTCDate()`,
    says: "February has its leap day",
    right: one([2027, 2], 28),
    wrong: [one([2028, 2], 29), one([2024, 2], 29)],
    sealed: [one([2000, 2], 29), one([2100, 2], 28)],
    size: 60,
  },
  {
    name: "drawing",
    file: "src/board/undo.ts",
    fn: "after",
    args: "acts: string[]",
    bug: `acts.filter((a) => a !== "undo")`,
    mend: `acts.reduce<string[]>((all, a) => (a === "undo" ? all.slice(0, -1) : [...all, a]), [])`,
    says: "Undo takes the last stroke back",
    right: one([["a", "b"]], ["a", "b"]),
    wrong: [one([["a", "b", "undo"]], ["a"]), one([["a", "undo", "c"]], ["c"])],
    sealed: [one([["a", "b", "undo", "undo"]], []), one([["x", "y", "undo", "z"]], ["x", "z"])],
    size: 100,
  },
];

const KEYS = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
/** TEST: made anew for each run, and good for nothing else. */
export const TEST_SEAL = { open: KEYS.privateKey, close: KEYS.publicKey };

export type ProjectText = Readonly<Record<string, string>>;
export const jsonText = (written: unknown): string => `${JSON.stringify(written, null, 2)}\n`;
export const codeOf = ({ fn, args }: ProofProject, body: string): string =>
  `export const ${fn} = (${args}) => ${body};\n`;
export const folderOf = ({ entry = "src/main.ts" }: ProofProject): string => entry.replace(/main\.ts$/, "");
export const proofOf = ({ says, file, fn, right, wrong }: ProofProject): Proof => {
  return { says, asks: `${file}#${fn}`, cases: [right, ...wrong] };
};
export const CALM = "export const calm = (n: number): number => Math.max(0, n);\n";
export const TWICE = "export const twice = (n: number): number => n * 2;\n";

/** Pieces that count on from each other in seven chains, so that the program really uses every file. */
function pieces(folder: string, size: number): Record<string, string> {
  const files: Record<string, string> = {};
  for (let at = 0; at < size; at += 1) {
    const before = at - 7;
    const importing =
      before < 0 ? "" : `import { piece${before} } from "#${folder}part-${at % 7}/piece-${before}.ts";\n`;
    const body = before < 0 ? `n + ${at}` : `piece${before}(n) + ${at}`;
    files[`${folder}part-${at % 7}/piece-${at}.ts`] =
      `${importing}export const piece${at} = (n: number): number => ${body};\n`;
  }
  return files;
}

export function filesOf(project: ProofProject): Record<string, string> {
  const { name, entry = "src/main.ts", size, file, fn, extra } = project;
  const folder = folderOf(project);
  const last = Array.from({ length: 7 }, (_, at) => size - 1 - at);
  const main = [
    ...last.map((at) => `import { piece${at} } from "#${folder}part-${at % 7}/piece-${at}.ts";`),
    `import { calm, twice } from "#${folder}calm.ts";`,
    `import { ${fn} } from "#${file}";`,
    ...(extra ? ['import { pages } from "#src/text/pages.ts";', "console.log(pages);"] : []),
    `console.log(calm(1), twice(2), typeof ${fn}, ${last.map((at) => `piece${at}(1)`).join(" + ")});`,
    "",
  ].join("\n");
  const imports = { "#src/*": "./src/*", "#packages/*": "./packages/*", "#apps/*": "./apps/*" };
  const decisions = Array.from({ length: 15 }, (_, at): [string, string] => [
    `decisions/2026-12-${String(at + 1).padStart(2, "0")}-choice-${at}.md`,
    `We chose way ${at}, because the other cost more.\n`,
  ]);
  const calmCases = [one([3], 3), one([-1], 0), one([0], 0)];
  const filmCases = [one([1], 2), one([2], 4), one([0], 0)];
  return {
    "package.json": jsonText({ name, type: "module", scripts: { start: `bun ${entry}` }, imports }),
    "README.md": `# TEST ${name}\n`,
    ...extra,
    ...pieces(folder, size),
    ...Object.fromEntries(decisions),
    [entry]: main,
    [file]: codeOf(project, project.bug),
    [`${folder}calm.ts`]: `${CALM}${TWICE}`,
    "WISHES.md": "# Wishes\n\n- Read blood tests\n- A map of shops nearby\n- Speak ten languages\n",
    "proofs/seal.pub": TEST_SEAL.close,
    "proofs/main.json": jsonText(proofOf(project)),
    "proofs/main.sealed": sealCases(project.sealed, TEST_SEAL.close),
    "proofs/calm.json": jsonText({ says: "Nothing falls below zero", asks: `${folder}calm.ts#calm`, cases: calmCases }),
    "proofs/film.json": jsonText({
      says: "A film is cut in two",
      asks: `${folder}calm.ts#twice`,
      needs: "no-such-tool-TEST",
      cases: filmCases,
    }),
  };
}
