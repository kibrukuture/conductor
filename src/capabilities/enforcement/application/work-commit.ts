import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConductorError } from "#src/shared/core.ts";
import { GIT } from "#src/shared/git.ts";

/**
 * What lies in the folder now, as a commit no branch knows about. The project's
 * files, its index and its history stay as they are; git clears it away by itself.
 */
export function workCommit(root: string): string {
  const folder = mkdtempSync(join(tmpdir(), "conductor-index-"));
  const names = { NAME: "Conductor", EMAIL: "conductor@localhost" };
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(folder, "index"),
    GIT_AUTHOR_NAME: names.NAME,
    GIT_AUTHOR_EMAIL: names.EMAIL,
    GIT_COMMITTER_NAME: names.NAME,
    GIT_COMMITTER_EMAIL: names.EMAIL,
  };
  const run = (args: readonly string[]): string => {
    const outcome = Bun.spawnSync([...GIT, "-C", root, ...args], { env, stdout: "pipe", stderr: "pipe" });
    if (outcome.exitCode !== 0) throw new ConductorError("conflict", outcome.stderr.toString().trim());
    return outcome.stdout.toString().trim();
  };
  try {
    run(["read-tree", "HEAD"]);
    run(["add", "--all"]);
    return run(["commit-tree", run(["write-tree"]), "-p", "HEAD", "-m", "the work as it lies here"]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
