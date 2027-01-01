import { expect, test } from "bun:test";
import { join } from "node:path";
import { standingOf, standingText } from "#src/app/next-command.ts";
import { agreeOnJob } from "#src/capabilities/proofs/index.ts";
import { commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";
import { filesOf, PROOF_PROJECTS } from "#test/proof-projects.ts";

const [ALLERGY] = PROOF_PROJECTS;
if (!ALLERGY) throw new Error("TEST: there are no projects");
const PROGRAM = join(import.meta.dir, "..", "bin", "conductor.ts");
const files = (list: string) => ({ ...filesOf(ALLERGY), "WISHES.md": list });
const wished = async (list: string): Promise<string[]> =>
  standingText(await standingOf(fixtureRepo(files(list))))
    .split("\n")
    .filter((line) => line.startsWith("WISHED"))
    .map((line) => line.slice("WISHED     ".length));

const LIST = `# Wishes

- Stands alone

## 1. Speed

- **Answer sooner**: under a second [calm]
- Read faster

## 2. The camera

- Ink
- Small print [main]

## Other things

- A clock
`;

test("a bundle is open until everything in it holds, and the first open one is the one to build", async () => {
  expect(await wished(LIST)).toEqual([
    "1. Speed (build this one now, whole): Answer sooner · Read faster",
    "2. The camera: Ink · Small print",
    "in no bundle: Stands alone · A clock",
  ]);
});

test("only proofs that hold make a bundle done: not words, a proof that is broken or one that isn't there", async () => {
  const open = "1. Speed (build this one now, whole): Done";
  expect(await wished("## 1. Speed\n\n- Done: answer sooner\n")).toEqual([open]);
  expect(await wished("## 1. Speed\n\n- Done: answer sooner [main]\n")).toEqual([open]);
  expect(await wished("## 1. Speed\n\n- Done: answer sooner [no-such-proof]\n")).toEqual([open]);
});

test("when a bundle is done it says so, and the one after it is to be built", async () => {
  expect(await wished("## 1. Speed\n\n- Sooner [calm]\n\n## 2. Ink\n\n- Ink\n")).toEqual([
    "1. Speed: done",
    "2. Ink (build this one now, whole): Ink",
  ]);
});

test("a list without numbered headings is told as before", async () => {
  expect(await wished("## Later\n\n- Ink\n- Sooner [calm]\n")).toEqual(["Ink"]);
});

const commits = (root: string) => {
  const run = Bun.spawnSync([process.execPath, PROGRAM, "hook", "commit"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: run.exitCode, noted: run.stderr.toString() };
};

test("whoever commits without having said what was agreed is reminded, and never held up", () => {
  const root = fixtureRepo(files(LIST));
  writeFiles(root, { "README.md": "# changed\n" });
  const first = commits(root);
  expect(first.code).toBe(0);
  expect(first.noted).toContain("This branch says of no bundle what was agreed");
  agreeOnJob(root, "1. Speed. Next: measure.");
  expect(commits(root)).toEqual({ code: 0, noted: "" });
  commitAll(root, "told");
  git(root, ["checkout", "-q", "-b", "other"]);
  expect(commits(root).noted).toContain("what was agreed");
  const plain = fixtureRepo(files("- Ink\n- Read blood tests\n"));
  expect(commits(plain)).toEqual({ code: 0, noted: "" });
});
