import { expect, test } from "bun:test";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { standingOf, standingText } from "#src/app/next-command.ts";
import { agreedJobs, agreeOnJob, endJob } from "#src/capabilities/proofs/index.ts";
import { fixtureRepo, git } from "#test/enforcement-fixtures.ts";
import { filesOf, PROOF_PROJECTS } from "#test/proof-projects.ts";

const [ALLERGY] = PROOF_PROJECTS;
if (!ALLERGY) throw new Error("TEST: there are no projects");
const JOB = "Clear the old notes. Next: run the tests. Never: the blackboard.";
const told = async (root: string): Promise<string> => standingText(await standingOf(root));

test("what was agreed is told first, in every working copy, until it is over", async () => {
  const root = fixtureRepo(filesOf(ALLERGY));
  expect(await told(root)).toContain("No job is agreed on.");
  agreeOnJob(root, `  ${JOB.replace(" Next", "\n Next")} `, new Date("2026-12-30T18:02:00Z"));
  const side = `${root}-side`;
  git(root, ["worktree", "add", "-q", side, "-b", "feature/side"]);
  expect((await told(root)).split("\n")[1]).toBe(
    `AGREED     ${JOB}  (master, you are on it, said 2026-12-30 18:02 UTC)`,
  );
  expect((await told(side)).split("\n")[1]).toBe(`AGREED     ${JOB}  (master, said 2026-12-30 18:02 UTC)`);
  expect(await told(side)).not.toContain("No job is agreed on.");
  agreeOnJob(side, "Another one");
  expect(agreedJobs(root).map(({ branch }) => branch)).toEqual(["feature/side", "master"]);
  expect(git(root, ["status", "--porcelain"])).toBe("");
  expect([endJob(root), endJob(root)]).toEqual([true, false]);
  expect(agreedJobs(root).map(({ job }) => job)).toEqual(["Another one"]);
  rmSync(side, { recursive: true, force: true });
});

test("a job is one short line, a new one takes the place of the old, and a spoilt file is none", () => {
  const root = fixtureRepo(filesOf(ALLERGY));
  expect(() => agreeOnJob(root, " \n ")).toThrow("say in a line");
  expect(() => agreeOnJob(root, "x".repeat(301))).toThrow("at most 300");
  expect(agreedJobs(root)).toEqual([]);
  agreeOnJob(root, "x".repeat(300));
  agreeOnJob(root, JOB);
  expect(agreedJobs(root).map(({ job }) => job)).toEqual([JOB]);
  const folder = join(root, ".git", "conductor-jobs");
  const [file = ""] = readdirSync(folder);
  writeFileSync(join(folder, file), '{"job":');
  expect(agreedJobs(root)).toEqual([]);
});

test("of many wishes each is named, and another list is only counted", async () => {
  const many = Array.from({ length: 14 }, (_, at) => `- **Wish ${at}.** ${"words ".repeat(40)}`).join("\n");
  const last = "- Podcasts, cut by talking (somebody, 2026): with versions";
  const files = {
    ...filesOf(ALLERGY),
    "WISHES.md": `${many}\n${last}\n`,
    "a/plan/WISHES.md": "- Old one\n- Older one\n",
  };
  const lines = (await told(fixtureRepo(files))).split("\n").filter((line) => line.startsWith("WISHED"));
  expect(lines).toHaveLength(2);
  for (let at = 0; at < 14; at += 1) expect(lines[0]).toContain(`Wish ${at} · `);
  expect(lines[0]).toEndWith(" · Podcasts, cut by talking");
  expect(lines[1]).toBe("WISHED     2 lines more in a/plan/WISHES.md");
});
