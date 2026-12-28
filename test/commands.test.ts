import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { workflowText } from "#src/app/connect-command.ts";
import { main } from "#src/app/main.ts";
import type { Output } from "#src/app/output.ts";
import { LiveJudge } from "#src/app/watch-command.ts";
import { drawWatch, findingKey } from "#src/app/watch-screen.ts";
import { runConductorCheck } from "#src/capabilities/enforcement/index.ts";
import { CLEAN_SOURCE, commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";

const PACKAGE_FILE = { name: "test", type: "module", imports: { "#src/*": "./src/*" } };
const PACKAGE = JSON.stringify(PACKAGE_FILE);
const CLEAN = { "package.json": PACKAGE, "src/a.ts": CLEAN_SOURCE };
const BAD_LINE = "export const wrong = JSON.parse('1') as number;\n";
/** The program as git and agents start it: its source, or the one file made from it when the environment names one. */
const BUILT_PROGRAM = process.env["CONDUCTOR_TEST_PROGRAM"];
const PROGRAM = BUILT_PROGRAM
  ? [BUILT_PROGRAM]
  : [process.execPath, join(import.meta.dir, "..", "bin", "conductor.ts")];

async function run(...argv: string[]): Promise<{ readonly code: number; readonly text: string }> {
  const lines: string[] = [];
  const output: Output = {
    line: (text) => void lines.push(text),
    note: (text) => void lines.push(text),
    isColor: false,
  };
  return { code: await main(argv, output), text: lines.join("\n") };
}

/** Starts the program itself, the way git and an agent do. */
function start(cwd: string, args: readonly string[], input: string) {
  const outcome = Bun.spawnSync([...PROGRAM, ...args], {
    cwd,
    env: { ...process.env },
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: outcome.exitCode, text: outcome.stderr.toString() };
}

describe("the program", () => {
  test("a word it does not know is refused, never passed over", async () => {
    expect((await run("chekc")).code).toBe(2);
    expect((await run("check", "--strict=off")).code).toBe(2);
    expect((await run("check", "--ignore", "CTS-ANY")).code).toBe(2);
    expect((await run("help")).text).toContain("It never writes any");
  });

  test("--work judges what is not committed yet; without it, unsaved work is no clean verdict", async () => {
    const root = fixtureRepo(CLEAN);
    expect((await run("check", root, "--work")).code).toBe(0);
    writeFiles(root, { "src/b.ts": BAD_LINE });
    const work = await run("check", root, "--work");
    expect(work.code).toBe(1);
    expect(work.text).toContain("src/b.ts:1");
    expect((await run("check", root)).text).toContain("CTS-DIRTY-TREE");
  });

  test("--quick gives the very same verdict, the second time too", async () => {
    const root = fixtureRepo({
      ...CLEAN,
      "src/b.ts": BAD_LINE,
      "src/c.ts": "export const c: string = JSON.parse('1');\n",
    });
    const read = (text: string) => text.split("\n").slice(1);
    const whole = await run("check", root);
    expect(read((await run("check", root, "--quick")).text)).toEqual(read(whole.text));
    expect(read((await run("check", root, "--quick")).text)).toEqual(read(whole.text));
  });

  test("--quick judges a file again when what it imports has changed", async () => {
    const reader = 'import { size } from "#src/size.ts";\nexport const double: number = size * 2;\n';
    const root = fixtureRepo({ ...CLEAN, "src/size.ts": "export const size = 2;\n", "src/reader.ts": reader });
    expect((await run("check", root, "--quick")).code).toBe(0);
    writeFiles(root, { "src/size.ts": "const read = (): any => 2;\nexport const size = read();\n" });
    commitAll(root, "size is unchecked now");
    expect((await run("check", root, "--quick")).text).toContain("src/reader.ts:2:31 CTS-ANY-LEAK");
  });

  test("--tests runs the project's tests, and refuses one that nothing starts", async () => {
    const failing =
      'import { expect, test } from "bun:test";\nimport { portOf } from "#src/a.ts";\ntest("port", () => { expect(portOf({ port: 1 })).toBe(2); });\n';
    const root = fixtureRepo({ ...CLEAN, "test/a.test.ts": failing });
    const { code, text } = await run("check", root, "--tests");
    expect(code).toBe(1);
    expect(text).toContain("CTS-TESTS-FAILED");
    expect(text).toContain("CTS-NO-ENTRY");
  });
});

describe("begin here", () => {
  test("one wrong type that breaks many files is named first", () => {
    const user = (name: string) =>
      `import type { Person } from "#src/person.ts";\nexport const ${name} = (person: Person): string => person.name;\n`;
    const root = fixtureRepo({
      "package.json": PACKAGE,
      "src/person.ts": "export interface Person {\n  readonly nmae: Text;\n}\n",
      "src/one.ts": user("one"),
      "src/two.ts": user("two"),
      "src/three.ts": user("three"),
    });
    expect(runConductorCheck(root).firstFix).toEqual({ file: "src/person.ts", line: 2, findingCount: 3 });
  });
});

describe("what judges a change", () => {
  test("a change that loosens it is refused; one that adds a rule is not", async () => {
    const rule = (id: string) => ({
      id,
      message: "it broke once already",
      fix: "Write it the other way.",
      patterns: ["breaks()"],
      bad: ["breaks();"],
      good: ["works();"],
    });
    const rules = (...ids: string[]) => JSON.stringify({ rules: ids.map(rule) });
    const workflow = ".github/workflows/conductor.yml";
    const root = fixtureRepo({ ...CLEAN, [workflow]: "on: push\n", "conductor.rules.json": rules("OWN-A") });
    writeFiles(root, { "conductor.rules.json": rules("OWN-A", "OWN-B") });
    commitAll(root, "one more");
    expect((await run("check", root, "--base", "HEAD~1")).code).toBe(0);
    writeFiles(root, { [workflow]: "on: never\n", "conductor.rules.json": rules("OWN-B") });
    commitAll(root, "TEST looser");
    const { text } = await run("check", root, "--base", "HEAD~1", "--github");
    expect(text).toContain(`${workflow}:1:1 CTS-GATE-CHANGED`);
    expect(text).toContain("the rule OWN-A");
    expect(text).toContain(`::error file=${workflow},line=1,col=1,title=CTS-GATE-CHANGED::`);
  });
});

describe("a bug becomes a rule", () => {
  const RULE = ["--id", "OWN-NO-LOCAL-TIME", "--pattern", "new Date()", "--bad", "const now = new Date();"];
  const WORDS = [
    "--message",
    "the time of this machine is not the person's",
    "--fix",
    "Ask the clock that was handed in.",
  ];
  const GOOD = ["--good", "const day = new Date(text);"];

  test("it is tried first, written with --yes, and every check knows it from then on", async () => {
    const root = fixtureRepo({
      ...CLEAN,
      "src/late.ts": "export const isLate = (at: number): boolean => new Date().getTime() > at;\n",
    });
    const tried = await run("learn", root, ...RULE, ...GOOD, ...WORDS);
    expect(tried.text).toContain("It would catch 1 places here today");
    expect(existsSync(join(root, "conductor.rules.json"))).toBe(false);
    expect((await run("learn", root, ...RULE, ...GOOD, ...WORDS, "--yes")).code).toBe(0);
    expect((await run("check", root, "--work")).text).toContain("src/late.ts:1:48 OWN-NO-LOCAL-TIME");
    expect((await run("learn", root, ...RULE, ...GOOD, ...WORDS, "--yes")).text).toContain("already");
  });

  test("one that refuses its own good example is not taken", async () => {
    const root = fixtureRepo(CLEAN);
    const { code, text } = await run("learn", root, ...RULE, "--good", "const now = new Date();", ...WORDS);
    expect(code).toBe(2);
    expect(text).toContain("refuses its own good example");
  });

  test("the file can only add: a word that switches a rule off is a finding", async () => {
    const root = fixtureRepo({
      ...CLEAN,
      "src/b.ts": BAD_LINE,
      "conductor.rules.json": JSON.stringify({ rules: [], off: ["CTS-AS"] }),
    });
    const { text } = await run("check", root);
    expect(text).toContain("CTS-OWN-RULE");
    expect(text).toContain("CTS-AS");
  });
});

describe("tests have to prove themselves", () => {
  test("a border no test stands on is found; one that is tested is not", async () => {
    const source =
      "export const isAdult = (age: number): boolean => age >= 18;\nexport const isChild = (age: number): boolean => age < 18;\n";
    const tests =
      'import { expect, test } from "bun:test";\nimport { isAdult, isChild } from "#src/a.ts";\ntest("ages", () => { expect([isAdult(17), isAdult(18)]).toEqual([false, true]); expect(isChild(3)).toBe(true); });\n';
    const root = fixtureRepo({ "package.json": PACKAGE, "src/a.ts": source, "test/a.test.ts": tests });
    const { code, text } = await run("prove", root);
    expect(code).toBe(1);
    expect(text).toContain("`<` was turned into `<=`");
    expect(text).not.toContain("src/a.ts:1:");
  }, 60_000);
});

describe("live watching", () => {
  test("what was saved is answered at once, and what it breaks elsewhere right after", () => {
    const reader = 'import { size } from "#src/size.ts";\nexport const double: number = size * 2;\n';
    const root = fixtureRepo({ ...CLEAN, "src/size.ts": "export const size = 2;\n", "src/reader.ts": reader });
    const judge = new LiveJudge(root, null);
    expect(judge.judgeAll().findings).toEqual([]);

    writeFileSync(join(root, "src/size.ts"), "export const size = 'two' as string;\n");
    const quick = judge.answerFor(new Set(["src/size.ts"]));
    expect(quick.isPending).toBe(true);
    expect(quick.findings.map((finding) => finding.ruleId)).toEqual(["CTS-AS"]);
    expect(judge.judgeAll().findings.map(({ file, ruleId }) => `${file} ${ruleId}`)).toContain(
      "src/reader.ts CTS-TSC-2362",
    );

    writeFileSync(join(root, "src/size.ts"), "export const size = 2;\n");
    judge.answerFor(new Set(["src/size.ts"]));
    expect(judge.judgeAll().findings).toEqual([]);
    rmSync(join(root, "src/size.ts"));
    expect(judge.judgeAll().findings.map((finding) => finding.file)).toContain("src/reader.ts");
  });

  test("the newest finding stands first, with its file, line and fix", () => {
    const finding = (file: string) => ({
      ruleId: "CTS-AS",
      file,
      line: 3,
      column: 1,
      message: "not proven",
      fixRecipe: "prove it",
    });
    const [older, newer] = [finding("src/old.ts"), finding("apps/phone/src/new.ts")];
    const lines = drawWatch(
      {
        project: "TEST",
        scope: {
          apps: [
            { folder: ".", kind: "server", fileCount: 9 },
            { folder: "apps/phone", kind: "phone", fileCount: 4 },
          ],
          notChecked: [{ language: "Swift", fileCount: 2 }],
        },
        findings: [older, newer],
        firstSeen: new Map([
          [findingKey(older), 1000],
          [findingKey(newer), 56_000],
        ]),
        fixedCount: 9,
        isPending: false,
        answerMs: 400,
        now: 60_000,
      },
      { width: 80, height: 40, isColor: false },
    );
    const text = lines.join("\n");
    expect(text.indexOf("apps/phone/src/new.ts:3")).toBeLessThan(text.indexOf("src/old.ts:3"));
    for (const part of ["4 s ago", "Fix: prove it", "Fixed since this began: 9", "Not checked: 2 Swift"])
      expect(text).toContain(part);
  });
});

describe("plugging it into a repository", () => {
  test("it shows first, writes with --yes, and one hook serves every branch and working copy", async () => {
    const root = fixtureRepo(CLEAN);
    expect((await run("connect", root)).text).toContain("Nothing is written yet");
    expect(existsSync(join(root, ".github"))).toBe(false);
    const connected = await run("connect", root, "--yes");
    expect(connected.code).toBe(0);
    // GitHub's two limits are said out loud: no blocking without a paid plan, no start in a public repository.
    expect(connected.text).toContain("needs a paid plan");
    expect(connected.text).toContain("allows the events pull_request_target, merge_group and push");
    // Whatever `conduct` is installed on this machine has no say in a test.
    git(root, ["add", "-A"]);
    git(root, ["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "connect"]);
    const copy = `${root}-copy`;
    git(root, ["worktree", "add", "-q", "-b", "any-other-branch", copy]);
    writeFiles(copy, { "src/b.ts": BAD_LINE });
    git(copy, ["add", "-A"]);
    const bin = join(copy, "..", `${basename(copy)}-bin`);
    writeFiles(bin, { conduct: `#!/bin/sh\nexec ${PROGRAM.map((part) => `"${part}"`).join(" ")} "$@"\n` });
    chmodSync(join(bin, "conduct"), 0o755);
    const commit = Bun.spawnSync(
      ["git", "-C", copy, "-c", "user.name=TEST", "-c", "user.email=t@example.invalid", "commit", "-m", "TEST"],
      {
        env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}` },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(commit.exitCode).not.toBe(0);
    expect(commit.stderr.toString()).toContain("src/b.ts:1");
    // A second time it changes nothing.
    const settings = readFileSync(join(root, ".claude/settings.json"), "utf8");
    await run("connect", root, "--yes");
    expect(readFileSync(join(root, ".claude/settings.json"), "utf8")).toBe(settings);
  });

  test("packages that are not installed are one finding that says what to do, and never a flood of others", async () => {
    const root = fixtureRepo({
      ...CLEAN,
      "package.json": JSON.stringify({
        ...PACKAGE_FILE,
        dependencies: { "test-package-that-is-nowhere": "1.0.0" },
      }),
      "src/uses.ts": 'import { made } from "test-package-that-is-nowhere";\n\nexport const used = made.of(1);\n',
    });
    for (const options of [{ isWork: true }, { ref: "HEAD" }]) {
      const { state, diagnostics } = runConductorCheck(root, options);
      expect(state).toBe("noncompliant");
      expect(diagnostics.map(({ ruleId }) => ruleId)).toEqual(["CTS-PACKAGES"]);
      expect(diagnostics[0]?.message).toContain("test-package-that-is-nowhere");
      expect(diagnostics[0]?.fixRecipe).toContain("bun install");
    }
    const live = new LiveJudge(root, null);
    expect(live.judgeAll().findings.map(({ ruleId }) => ruleId)).toEqual(["CTS-PACKAGES"]);
    expect(live.answerFor(new Set(["src/uses.ts"])).findings.map(({ ruleId }) => ruleId)).toEqual(["CTS-PACKAGES"]);
    live.close();
  });

  test("a hook somebody else wrote is never overwritten", async () => {
    const root = fixtureRepo(CLEAN);
    const hook = join(root, ".git/hooks/pre-commit");
    writeFiles(root, { ".git/hooks/pre-commit": "#!/bin/sh\necho mine\n" });
    expect((await run("connect", root, "--yes")).text).toContain("there is a hook already");
    expect(readFileSync(hook, "utf8")).toContain("echo mine");
  });

  test("the workflow judges the merge of any branch and names none but the default one", () => {
    const text = workflowText("trunk", "a".repeat(40));
    expect(text).toContain("pull_request_target:");
    expect(text).toContain('branches: ["trunk"]');
    expect(text).toContain(`kibrukuture/conductor@${"a".repeat(40)}`);
  });

  const endTurn = (root: string, id: string, isAgain: boolean) =>
    start(root, ["hook", "agent"], JSON.stringify({ cwd: root, session_id: id, stop_hook_active: isAgain }));

  test("GitHub's copy has no working folder, and is judged by its commit all the same", async () => {
    const root = fixtureRepo({ ...CLEAN, "src/b.ts": BAD_LINE });
    const bare = `${root}-bare`;
    git(root, ["clone", "-q", "--bare", root, bare]);
    const { code, text } = await run("check", bare, "--ref", "HEAD", "--github");
    expect(code).toBe(1);
    expect(text).toContain("::error file=src/b.ts,line=1");
    expect((await run("check", bare)).text).toContain("CTS-NOT-A-REPOSITORY");
  });

  test("an agent gets findings back with the line and the right way, as long as it gets anywhere", () => {
    const root = fixtureRepo(CLEAN);
    expect(endTurn(root, "a", false).code).toBe(0);
    writeFiles(root, { "src/b.ts": BAD_LINE, "src/c.ts": BAD_LINE });
    const first = endTurn(root, "a", false);
    expect(first.code).toBe(2);
    for (const part of ["src/b.ts:1:22 CTS-AS", BAD_LINE.trim(), "but this: const port = z.number()"]) {
      expect(first.text).toContain(part);
    }
    rmSync(join(root, "src/c.ts"));
    expect(endTurn(root, "a", true).text).toContain("from before are mended");
    // It changes nothing any more: three more chances, then it is let go, and that is said.
    expect([1, 2].map(() => endTurn(root, "a", true).code)).toEqual([2, 2]);
    const last = endTurn(root, "a", true);
    expect(last.code).toBe(0);
    expect(last.text).toContain("mended none of them");
  });

  test("an agent whose new test notices nothing gets that back too, and its files stay as they are", () => {
    const root = fixtureRepo(CLEAN);
    const source = "export const isAdult = (age: number): boolean => age >= 18;\n";
    writeFiles(root, {
      "src/main.ts": 'import { isAdult } from "#src/age.ts";\nconsole.log(isAdult(3));\n',
      "src/age.ts": source,
      "test/age.test.ts":
        'import { expect, test } from "bun:test";\nimport { isAdult } from "#src/age.ts";\ntest("grown up", () => { expect(isAdult(40)).toBe(true); });\n',
    });
    const before = git(root, ["status", "--porcelain"]);
    const sentBack = endTurn(root, "b", false);
    expect(sentBack.code).toBe(2);
    expect(sentBack.text).toContain("src/age.ts:1:1 CTS-TEST-BLIND");
    expect(readFileSync(join(root, "src/age.ts"), "utf8")).toBe(source);
    expect(git(root, ["status", "--porcelain"])).toBe(before);
  }, 60_000);

  test("a bad commit does not leave the computer, whichever branch it is on", () => {
    const root = fixtureRepo(CLEAN);
    git(root, ["checkout", "-q", "-b", "one-of-a-thousand"]);
    writeFiles(root, { "src/b.ts": BAD_LINE });
    commitAll(root, "TEST bad");
    const bad = git(root, ["rev-parse", "HEAD"]);
    const line = (commit: string) => `refs/heads/x ${commit} refs/heads/x ${"0".repeat(40)}\n`;
    expect(start(root, ["hook", "push"], line(bad)).code).toBe(1);
    expect(start(root, ["hook", "push"], line(git(root, ["rev-parse", "HEAD~1"]))).code).toBe(0);
    // Deleting a branch sends no commit.
    expect(start(root, ["hook", "push"], line("0".repeat(40))).code).toBe(0);
  });
});
