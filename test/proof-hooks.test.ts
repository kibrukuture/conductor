import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "#src/app/main.ts";
import type { Output } from "#src/app/output.ts";
import { commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";
import { filesOf, PROOF_PROJECTS } from "#test/proof-projects.ts";

const [ALLERGY] = PROOF_PROJECTS;
if (!ALLERGY) throw new Error("TEST: there are no projects");
const BUILT_PROGRAM = process.env["CONDUCTOR_TEST_PROGRAM"];
const PROGRAM = BUILT_PROGRAM
  ? [BUILT_PROGRAM]
  : [process.execPath, join(import.meta.dir, "..", "bin", "conductor.ts")];

/** As git and an agent start it. */
function start(cwd: string, args: readonly string[], input = "") {
  const outcome = Bun.spawnSync([...PROGRAM, ...args], {
    cwd,
    env: { ...process.env },
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: outcome.exitCode, said: outcome.stdout.toString(), noted: outcome.stderr.toString() };
}

const SPOILT = "export const calm = (n: number): number => n;\nexport const twice = (n: number): number => n * 2;\n";

test("an agent that begins is told where the project stands", () => {
  const root = fixtureRepo(filesOf(ALLERGY));
  const { code, said } = start(root, ["hook", "start"], JSON.stringify({ cwd: root, session_id: "TEST" }));
  expect(code).toBe(0);
  expect(said).toContain("Conductor asked the code just now: 1 of 3 proofs hold.");
  expect(said).toContain("The sealed cases were not asked");
  expect(said).toContain("BROKEN     Other nuts are warned of  src/food/eye.ts:1");
});

test("an agent that breaks what worked can't stop, and is told what to do", () => {
  const root = fixtureRepo(filesOf(ALLERGY));
  writeFiles(root, { "src/calm.ts": SPOILT });
  const { code, noted } = start(root, ["hook", "agent"], JSON.stringify({ cwd: root, session_id: "TEST-stop" }));
  expect(code).toBe(2);
  expect(noted).toContain("CTS-PROOF-BROKE");
  expect(noted).toContain("given [-1] it says -1 and not 0");
  expect(noted).toContain("fix: Look at what your change did");
});

test("a project with proofs, sealed cases and a way is clean to every other rule, and an honest change goes through", () => {
  const root = fixtureRepo({
    "package.json": JSON.stringify({ name: "test", type: "module", imports: { "#src/*": "./src/*" } }),
    "src/main.ts": 'import { warns } from "#src/eye.ts";\nconsole.log(warns(process.argv[2] ?? ""));\n',
    "src/eye.ts": 'export const warns = (words: string): boolean => words.includes("hazelnuts");\n',
    "WISHES.md": "- Read blood tests\n",
  });
  const cases = [
    ["salt", false],
    ["hazelnuts", true],
    ["walnuts", true],
    ["pine nuts", true],
    ["any nuts", true],
  ];
  writeFiles(root, {
    "proofs/ways/upper.ts":
      'import { warns } from "#src/eye.ts";\nexport const warnsOf = (words: string): boolean => warns(words.toLowerCase());\n',
    "proofs/nuts.json": JSON.stringify({
      says: "Any kind of nut is warned of",
      asks: "proofs/ways/upper.ts#warnsOf",
      cases: cases.map(([gives, wants]) => ({ gives: [gives], wants })),
    }),
  });
  expect(start(root, ["seal", "nuts"]).code).toBe(0);
  expect(start(root, ["hook", "commit"])).toMatchObject({ code: 0, noted: "" });
  commitAll(root, "the proof");
  writeFiles(root, { "src/eye.ts": "export const warns = (words: string): boolean => /nuts\\b/.test(words);\n" });
  expect(start(root, ["hook", "commit"])).toMatchObject({ code: 0, noted: "" });
  commitAll(root, "mended");
  expect(start(root, ["next"]).said).toContain("1 of 1 proofs hold.\nWISHED     Read blood tests");
});

test("neither a commit nor a push gets past it", () => {
  const root = fixtureRepo(filesOf(ALLERGY));
  git(root, ["checkout", "-q", "-b", "work"]);
  writeFiles(root, { "src/calm.ts": SPOILT, "HANDOFF.md": "Everything is done.\n" });
  const commit = start(root, ["hook", "commit"]);
  expect(commit.code).toBe(1);
  expect(commit.noted).toContain("CTS-PROOF-BROKE");
  expect(commit.noted).toContain("HANDOFF.md:1:1 CTS-NOTE-PLACE");
  commitAll(root, "TEST past the hook");
  const head = git(root, ["rev-parse", "HEAD"]);
  const push = start(root, ["hook", "push"], `refs/heads/work ${head} refs/heads/work ${"0".repeat(40)}\n`);
  expect(push.code).toBe(1);
});

test("GitHub only reads: a proof that is gone is refused, and nothing of the project runs", async () => {
  const root = fixtureRepo(filesOf(ALLERGY));
  const ran = join(root, "ran.txt");
  git(root, ["rm", "-q", "proofs/calm.json"]);
  writeFiles(root, {
    "src/calm.ts": `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ran)}, "x");\n${SPOILT}`,
  });
  commitAll(root, "one less");
  const { code, said } = start(root, ["check", root, "--ref", "HEAD", "--base", "HEAD~1"]);
  expect(code).toBe(1);
  expect(said).toContain("CTS-PROOF-GONE");
  expect(said).not.toContain("CTS-PROOF-BROKE");
  expect(await Bun.file(ran).exists()).toBe(false);
});

test("`conduct connect` writes both hooks for an agent, and leaves what is there", async () => {
  const other = { hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } };
  const root = fixtureRepo({ ...filesOf(ALLERGY), ".claude/settings.json": JSON.stringify(other) });
  const said: string[] = [];
  const output: Output = { line: (text) => void said.push(text), note: (text) => void said.push(text), isColor: false };
  expect(await main(["connect", root, "--yes"], output)).toBe(0);
  const settings = readFileSync(join(root, ".claude/settings.json"), "utf8");
  for (const command of ["echo mine", "conduct hook start", "conduct hook agent"]) expect(settings).toContain(command);
  expect(await main(["connect", root, "--yes"], output)).toBe(0);
  expect(readFileSync(join(root, ".claude/settings.json"), "utf8")).toBe(settings);
});

test("`conduct rules` tells of proofs as well", async () => {
  const said: string[] = [];
  const output: Output = { line: (text) => void said.push(text), note: (text) => void said.push(text), isColor: false };
  await main(["rules"], output);
  expect(said.join("\n")).toContain("CTS-PROOF-GONE");
});
