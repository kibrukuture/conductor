import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { ConductorError, parseJson } from "#src/shared/core.ts";
import { gitText } from "#src/shared/git.ts";

const LONGEST_JOB = 300;

const jobSchema = z.object({ branch: z.string(), job: z.string(), saidAt: z.iso.datetime() });

/** What somebody and an agent agreed on. It says what is meant to happen, and never what was done. */
export type AgreedJob = z.infer<typeof jobSchema>;

/** Git's own folder is one for all working copies, so a job is seen from each of them, and no commit carries it. */
function jobsFolder(root: string): string {
  const shared = gitText(root, ["rev-parse", "--git-common-dir"]);
  if (shared === null)
    throw new ConductorError("invalid_input", "a job is kept with a git repository, and here is none");
  return join(resolve(root, shared), "conductor-jobs");
}

function branchOf(root: string): string {
  return gitText(root, ["branch", "--show-current"]) || "no branch";
}

/** One file for each branch, so two agents never write over each other. */
function jobFile(root: string): string {
  return join(jobsFolder(root), `${encodeURIComponent(branchOf(root))}.json`);
}

export function agreeOnJob(root: string, words: string, now = new Date()): AgreedJob {
  const job = words.replace(/\s+/g, " ").trim();
  if (job === "")
    throw new ConductorError(
      "invalid_input",
      "say in a line what was agreed, what comes next and what must not happen",
    );
  if (job.length > LONGEST_JOB)
    throw new ConductorError(
      "invalid_input",
      `a job is one line of at most ${LONGEST_JOB} signs, and this has ${job.length}`,
    );
  const agreed: AgreedJob = { branch: branchOf(root), job, saidAt: now.toISOString() };
  mkdirSync(jobsFolder(root), { recursive: true });
  writeFileSync(jobFile(root), `${JSON.stringify(agreed)}\n`);
  return agreed;
}

/** Whether there was one to end. */
export function endJob(root: string): boolean {
  const file = jobFile(root);
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}

/** The newest first. What can't be read is no job. */
export function agreedJobs(root: string): AgreedJob[] {
  if (gitText(root, ["rev-parse", "--git-common-dir"]) === null) return [];
  const folder = jobsFolder(root);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      const read = jobSchema.safeParse(parseJson(readFileSync(join(folder, name), "utf8")));
      return read.success ? [read.data] : [];
    })
    .toSorted((a, b) => b.saidAt.localeCompare(a.saidAt));
}
