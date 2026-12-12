import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git, mainBranch } from "#src/capabilities/truth/index.ts";
import { ConductorError } from "#src/shared/core.ts";

const PROGRAM_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** `conductor update`: brings this copy of Conductor to the latest finished version. */
export function updateConductor(out: (text: string) => void, root = PROGRAM_ROOT): number {
  const base = mainBranch(root);
  const branch = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout;
  if (branch !== base || git(root, ["status", "--porcelain"]).stdout) {
    throw new ConductorError("conflict", "this copy of Conductor is being worked on, so it is not updated");
  }
  const fetchRun = git(root, ["fetch", "-q", "origin", base]);
  if (fetchRun.code !== 0) throw new ConductorError("internal", `GitHub could not be reached: ${fetchRun.stderr}`);
  const titles = git(root, ["log", "--first-parent", "--format=%s", "HEAD..FETCH_HEAD"])
    .stdout.split("\n")
    .filter(Boolean);
  if (titles.length === 0) {
    out("Conductor is up to date.");
    return 0;
  }
  const previous = git(root, ["rev-parse", "HEAD"]).stdout;
  if (git(root, ["merge", "-q", "--ff-only", "FETCH_HEAD"]).code !== 0) {
    throw new ConductorError("conflict", "this copy of Conductor has changes of its own, so it is not updated");
  }
  for (const dir of [root, join(root, "tools", "typecheck")]) {
    const installRun = Bun.spawnSync([process.execPath, "install", "--frozen-lockfile"], { cwd: dir, stderr: "pipe" });
    if (installRun.exitCode === 0) continue;
    // Half an update is worse than none: the version that worked stays.
    git(root, ["reset", "-q", "--hard", previous]);
    throw new ConductorError(
      "internal",
      `the new version could not be installed: ${installRun.stderr.toString().trim()}`,
    );
  }
  out(`Conductor is updated, ${titles.length} ${titles.length === 1 ? "change" : "changes"}.`);
  return 0;
}
