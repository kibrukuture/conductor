import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { main } from "#src/app/main.ts";
import { commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";
import { filesOf, PROOF_PROJECTS } from "#test/proof-projects.ts";

const [ALLERGY] = PROOF_PROJECTS;
if (!ALLERGY) throw new Error("TEST: there are no projects");

/** What GitHub's action does before it judges, with a folder in the place of GitHub. */
function fetched(root: string, before: string) {
  const temp = mkdtempSync(join(tmpdir(), "conductor-action-"));
  const envFile = join(temp, "env");
  writeFileSync(envFile, "");
  git(root, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  const run = Bun.spawnSync(["bash", join(import.meta.dir, "..", "scripts", "fetch-merge.sh")], {
    env: {
      PATH: process.env["PATH"] ?? "",
      RUNNER_TEMP: temp,
      GITHUB_ENV: envFile,
      GITHUB_SERVER_URL: `file://${dirname(root)}`,
      GITHUB_REPOSITORY: basename(root),
      GITHUB_SHA: git(root, ["rev-parse", "HEAD"]),
      TOKEN: "TEST",
      PULL_NUMBER: "",
      PULL_HEAD: "",
      PUSH_BEFORE: before,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(run.stderr.toString()).toBe("");
  const base = /^CONDUCTOR_BASE=--base=(\w+)$/m.exec(readFileSync(envFile, "utf8"))?.[1] ?? "";
  return { folder: join(temp, "conductor-project"), base };
}

test("a proof that the first of three pushed commits took away is missed on GitHub", async () => {
  const root = fixtureRepo(filesOf(ALLERGY));
  const before = git(root, ["rev-parse", "HEAD"]);
  rmSync(join(root, "proofs/calm.json"));
  commitAll(root, "one");
  for (const word of ["two", "three"]) {
    writeFiles(root, { "README.md": `# ${word}\n` });
    commitAll(root, word);
  }
  const { folder, base } = fetched(root, before);
  expect(base).toBe(before);
  const said: string[] = [];
  const output = {
    line: (text: string) => void said.push(text),
    note: (text: string) => void said.push(text),
    isColor: false,
  };
  await main(["check", folder, "--ref", git(root, ["rev-parse", "HEAD"]), "--base", base], output);
  expect(said.join("\n")).toContain("proofs/calm.json:1:1 CTS-PROOF-GONE");
});

test("a branch that is new is compared with the commit before", () => {
  const root = fixtureRepo(filesOf(ALLERGY));
  const first = git(root, ["rev-parse", "HEAD"]);
  writeFiles(root, { "README.md": "# two\n" });
  commitAll(root, "two");
  expect(fetched(root, "0".repeat(40)).base).toBe(first);
});

test("a push of a single commit is judged too, and what it took away is missed", async () => {
  const root = fixtureRepo(filesOf(ALLERGY));
  const before = git(root, ["rev-parse", "HEAD"]);
  rmSync(join(root, "proofs/calm.json"));
  commitAll(root, "the only one");
  const { folder, base } = fetched(root, before);
  expect(base).toBe(before);
  const said: string[] = [];
  const output = {
    line: (text: string) => void said.push(text),
    note: (text: string) => void said.push(text),
    isColor: false,
  };
  await main(["check", folder, "--ref", git(root, ["rev-parse", "HEAD"]), "--base", base], output);
  expect(said.join("\n")).toContain("proofs/calm.json:1:1 CTS-PROOF-GONE");
});
