import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { ConductorError } from "#src/shared/core.ts";

/** Resolves a workspace-relative path and refuses anything that escapes the root. */
export function resolveInside(root: string, relative: string): string {
  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const target = resolve(realRoot, relative);
  const segments: string[] = [];
  let probePath = target;
  for (;;) {
    try {
      lstatSync(probePath);
      break;
    } catch {
      const parent = dirname(probePath);
      if (parent === probePath) break;
      segments.unshift(basename(probePath));
      probePath = parent;
    }
  }
  let realProbePath = probePath;
  try {
    realProbePath = realpathSync(probePath);
  } catch {
    throw new ConductorError("policy_denied", `path escapes workspace root: ${relative}`);
  }
  const realTarget = segments.length > 0 ? join(realProbePath, ...segments) : realProbePath;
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
      .map((line) => {
        const raw = line.slice(3).trim();
        const arrowIndex = raw.indexOf(" -> ");
        return arrowIndex === -1 ? raw : raw.slice(arrowIndex + 4);
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}
