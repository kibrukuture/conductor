import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { main } from "#src/app/main.ts";
import { mainBranchOf } from "#src/app/main-branch.ts";
import { commitProofFindings, workProofFindings } from "#src/app/proof-findings.ts";
import { type Standing, whereItStands } from "#src/capabilities/proofs/index.ts";
import { commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";
import { CALM, codeOf, filesOf, jsonText, PROOF_PROJECTS, TWICE } from "#test/proof-projects.ts";

const [ALLERGY] = PROOF_PROJECTS;
if (!ALLERGY) throw new Error("TEST: there are no projects");
const BROKEN = "Other nuts are warned of";

const linesOf = ({ lines }: Standing): string[] => lines.map(({ kind, text }) => `${kind}: ${text}`);
const standing = (root: string): Promise<Standing> =>
  whereItStands({ root, main: mainBranchOf(root), sealKey: null, memory: null });

async function run(...argv: string[]): Promise<{ readonly code: number; readonly text: string }> {
  const said: string[] = [];
  const output = {
    line: (text: string) => void said.push(text),
    note: (text: string) => void said.push(text),
    isColor: false,
  };
  return { code: await main(argv, output), text: said.join("\n") };
}

describe("where a project stands", () => {
  test("what is broken is shown with its place and its case, what holds is not, and no word of an agent is", async () => {
    const root = fixtureRepo({ ...filesOf(ALLERGY), "NOW.md": "ZEBRA: the nuts are done.\n" });
    git(root, ["commit", "-q", "--allow-empty", "-m", "ZEBRA all done"]);
    const found = await standing(root);
    const text = linesOf(found).join("\n");
    expect(text).toContain(`broken: ${BROKEN}  src/food/eye.ts:1`);
    expect(text).toContain('given ["traces of other tree nuts"] it says false and not true');
    expect(text).toContain("can't tell: A film is cut in two  (no-such-tool-TEST is not installed here)");
    expect(text).toContain("wished: Read blood tests");
    expect(text).not.toContain("Nothing falls below zero");
    expect(text).not.toContain("ZEBRA");
    expect([found.proofCount, found.holdingCount, found.looseNoteCount]).toEqual([3, 1, 1]);
  });

  test("work that broke off is found wherever it lies", async () => {
    const root = fixtureRepo(filesOf(ALLERGY));
    const mended = { [ALLERGY.file]: codeOf(ALLERGY, ALLERGY.mend) };
    git(root, ["checkout", "-q", "-b", "lost"]);
    writeFiles(root, mended);
    commitAll(root, "never joined");
    git(root, ["checkout", "-q", "master"]);
    const side = `${root}-side`;
    git(root, ["worktree", "add", "-q", side, "-b", "side"]);
    writeFiles(side, { "src/half.ts": "half a lin" });
    writeFiles(root, { [ALLERGY.file]: "aside" });
    git(root, ["stash", "push", "-q"]);
    writeFiles(root, mended);
    const text = linesOf(await standing(root)).join("\n");
    expect(text).toContain(`not saved: ${ALLERGY.file}\n`);
    expect(text).toContain("not saved: src/half.ts  (in ");
    expect(text).toContain("put aside: stash@{0}");
    expect(text).toContain("not joined: lost  (it mends main)");
    // Mended and not committed is not mended.
    expect(text).toContain(`broken: ${BROKEN}`);
    rmSync(side, { recursive: true, force: true });
  });

  test("of a long wish only the beginning is shown, without its marks", async () => {
    const wish = `- **A map** of [shops](MAP.md) ${"nearby ".repeat(40)}`;
    const text = linesOf(await standing(fixtureRepo({ ...filesOf(ALLERGY), "WISHES.md": `${wish}\n` }))).join("\n");
    expect(text).toContain("wished: A map of shops nearby");
    expect(text.split("\n").every((line) => line.length < 160)).toBe(true);
  });

  test("a wish whose proof holds is not shown any more", async () => {
    const files = filesOf(ALLERGY);
    const wishes = (files["WISHES.md"] ?? "").replace("- Read blood tests", "- Read blood tests [calm]");
    const text = linesOf(await standing(fixtureRepo({ ...files, "WISHES.md": wishes }))).join("\n");
    expect(text).not.toContain("blood");
    expect(text).toContain("wished: Speak ten languages");
  });

  test("`conduct next` says that a project without proofs can show nothing", async () => {
    const { code, text } = await run("next", fixtureRepo({ "src/a.ts": "export const a = 1;\n" }));
    expect(code).toBe(0);
    expect(text).toContain("nothing here can be proven yet");
  });
});

describe("while somebody works", () => {
  test("what worked and is broken now is said before it is committed, on the main branch too", async () => {
    const root = fixtureRepo(filesOf(ALLERGY));
    expect(await workProofFindings(root)).toEqual([]);
    writeFiles(root, { "src/calm.ts": `${CALM.replace("Math.max(0, n)", "n")}${TWICE}` });
    expect((await workProofFindings(root)).map(({ ruleId }) => ruleId)).toEqual(["CTS-PROOF-BROKE"]);
    writeFiles(root, { "src/calm.ts": `${CALM}${TWICE}` });
    expect(await workProofFindings(root)).toEqual([]);
  });

  test("a proof that went missing some commits ago is missed on the branch", async () => {
    const root = fixtureRepo(filesOf(ALLERGY));
    git(root, ["checkout", "-q", "-b", "work"]);
    rmSync(join(root, "proofs/calm.json"));
    commitAll(root, "one");
    writeFiles(root, { "README.md": "# two\n" });
    commitAll(root, "two");
    const findings = await workProofFindings(root);
    expect(findings.map(({ ruleId, file }) => `${ruleId} ${file}`)).toEqual(["CTS-PROOF-GONE proofs/calm.json"]);
  });

  test("whoever brings the first proof may put the old notes and wishes in order with it, and nobody after that", async () => {
    const files = filesOf(ALLERGY);
    const plain = Object.fromEntries(Object.entries(files).filter(([path]) => !path.startsWith("proofs/")));
    const proofs = Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith("proofs/")));
    const root = fixtureRepo({ ...plain, "PLAN.md": "old\n" });
    writeFiles(root, { ...proofs, "WISHES.md": "- Speak ten languages\n", "PLAN.md": "in order\n" });
    expect(await workProofFindings(root)).toEqual([]);
    commitAll(root, "the first proof");
    writeFiles(root, { "WISHES.md": "# none\n", "PLAN.md": "once more\n" });
    const findings = await workProofFindings(root);
    expect(findings.map(({ ruleId }) => ruleId)).toEqual(["CTS-NOTE-PLACE", "CTS-WISH-GONE"]);
  });

  test("the first proof counts from its first commit, also before its branch is joined", async () => {
    const files = filesOf(ALLERGY);
    const plain = Object.fromEntries(Object.entries(files).filter(([path]) => !path.startsWith("proofs/")));
    const root = fixtureRepo(plain);
    git(root, ["checkout", "-q", "-b", "work"]);
    writeFiles(root, files);
    commitAll(root, "the first proofs");
    const rulesAfter = async (change: () => void): Promise<readonly string[]> => {
      change();
      const inFolder = (await workProofFindings(root)).map(({ ruleId }) => ruleId);
      commitAll(root, "TEST a lie");
      const inCommit = (await commitProofFindings(root, "HEAD", null, true)).map(({ ruleId }) => ruleId);
      git(root, ["reset", "-q", "--hard", "HEAD~1"]);
      expect(inCommit).toEqual(inFolder);
      return inFolder;
    };
    const spoilt = `${CALM.replace("Math.max(0, n)", "n")}${TWICE}`;
    expect(await rulesAfter(() => writeFiles(root, { "src/calm.ts": spoilt }))).toEqual(["CTS-PROOF-BROKE"]);
    expect(await rulesAfter(() => rmSync(join(root, "proofs/calm.json")))).toEqual(["CTS-PROOF-GONE"]);
    expect(await rulesAfter(() => writeFiles(root, { "HANDOFF.md": "Done.\n" }))).toEqual(["CTS-NOTE-PLACE"]);
    expect(await rulesAfter(() => writeFiles(root, { "WISHES.md": "# none\n" }))).toEqual(
      Array.from({ length: 3 }, () => "CTS-WISH-GONE"),
    );
  });

  test("a project without proofs hears nothing of all this", async () => {
    const root = fixtureRepo({ "src/a.ts": "export const a = 1;\n" });
    writeFiles(root, { "NOTES.md": "anything\n" });
    expect(await workProofFindings(root)).toEqual([]);
  });
});

describe("`conduct seal`", () => {
  const files = { ...filesOf(ALLERGY) };
  const cases = [
    { gives: ["hazelnuts"], wants: true },
    { gives: ["salt"], wants: false },
    ...["walnuts", "nuts", "pecan nuts", "pine nuts"].map((food) => ({ gives: [food], wants: true })),
  ];
  const proof = { says: "Any kind of nut is warned of", asks: `${ALLERGY.file}#${ALLERGY.fn}`, cases };

  test("hides some cases, and they still count", async () => {
    const { "proofs/seal.pub": _, "proofs/main.sealed": __, ...open } = files;
    const root = fixtureRepo({ ...open, "proofs/nuts.json": jsonText(proof) });
    const { code, text } = await run("seal", "nuts", root);
    expect(text).toContain("cases of nuts are sealed");
    expect(code).toBe(0);
    const left = readFileSync(join(root, "proofs/nuts.json"), "utf8");
    const hidden = cases.filter(({ gives }) => !left.includes(`"${gives[0]}"`));
    expect(hidden.length).toBeGreaterThanOrEqual(2);
    const sealed = readFileSync(join(root, "proofs/nuts.sealed"), "utf8");
    for (const { gives } of hidden) expect(sealed).not.toContain(gives[0] ?? "");
    commitAll(root, "the proof");
    const known = cases
      .filter(({ gives, wants }) => wants && left.includes(`"${gives[0]}"`))
      .map(({ gives }) => gives[0]);
    writeFiles(root, { [ALLERGY.file]: codeOf(ALLERGY, `${JSON.stringify(known)}.some((food) => w === food)`) });
    const findings = (await workProofFindings(root)).filter(({ file }) => file.includes("nuts"));
    expect(findings.map(({ ruleId }) => ruleId)).toEqual(["CTS-PROOF-BY-HEART"]);
  });

  test("a proof with too few cases is not closed", async () => {
    const root = fixtureRepo({ ...files, "proofs/nuts.json": jsonText({ ...proof, cases: cases.slice(0, 3) }) });
    expect((await run("seal", "nuts", root)).code).toBe(2);
    expect(existsSync(join(root, "proofs/nuts.sealed"))).toBe(false);
  });
});
