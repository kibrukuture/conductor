import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { ConductorError } from "#src/shared/core.ts";

/** Resolves a workspace-relative path and refuses anything that escapes the root. */
export function resolveInside(root: string, relative: string): string {
  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const target = resolve(realRoot, relative);
  const tail: string[] = [];
  let probePath = target;
  while (!existsSync(probePath)) {
    const parent = dirname(probePath);
    if (parent === probePath) break;
    tail.unshift(basename(probePath));
    probePath = parent;
  }
  const realProbePath = existsSync(probePath) ? realpathSync(probePath) : probePath;
  const realTarget = tail.length > 0 ? join(realProbePath, ...tail) : realProbePath;
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new ConductorError("policy_denied", `path escapes workspace root: ${relative}`);
  }
  return realTarget;
}

/** Workspace files with uncommitted changes, used to attribute failures. */
export function changedFiles(rootPath: string): string[] {
  try {
    const spawn = Bun.spawnSync(["git", "-C", rootPath, "status", "--porcelain"]);
    if (spawn.exitCode !== 0) return [];
    return spawn.stdout
      .toString()
      .split("\n")
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}
