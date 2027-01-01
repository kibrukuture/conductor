import type { Arguments } from "#src/app/arguments.ts";
import type { Output } from "#src/app/output.ts";
import { projectRoot } from "#src/app/project-root.ts";
import { agreedJobs, agreeOnJob, endJob } from "#src/capabilities/proofs/index.ts";

/** `conduct job "<line>"`, `conduct job done`, and `conduct job` alone: what was agreed, for whoever goes on with it. */
export function runJobCommand({ places }: Arguments, output: Output): number {
  const root = projectRoot(".");
  const words = places.join(" ");
  if (words === "done") {
    output.line(endJob(root) ? "The job of this branch is over." : "This branch had no job.");
    return 0;
  }
  if (words !== "") {
    const { branch } = agreeOnJob(root, words);
    output.line(`Whoever begins next is told this first (${branch}). \`conduct job done\` ends it.`);
    return 0;
  }
  const jobs = agreedJobs(root);
  for (const { branch, job } of jobs) output.line(`${branch}: ${job}`);
  if (jobs.length === 0) output.line("No job is agreed on.");
  return 0;
}
