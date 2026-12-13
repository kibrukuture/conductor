import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { ConductorError } from "#src/shared/core.ts";
import { GIT } from "#src/shared/git.ts";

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
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      // A concurrent git writer can hold the index briefly. Read without an
      // optional lock, and retry a transient failure instead of calling the
      // change set empty and burning an attempt.
      const child = Bun.spawnSync([
        ...GIT,
        "-C",
        rootPath,
        "--no-optional-locks",
        "status",
        "--porcelain",
        "--untracked-files=all",
      ]);
      if (child.exitCode !== 0) {
        if (attempt < 2) Bun.sleepSync(5);
        continue;
      }
      return child.stdout
        .toString()
        .split("\n")
        .map((line) => {
          const raw = line.slice(3).trim();
          const arrowIndex = raw.indexOf(" -> ");
          return arrowIndex === -1 ? raw : raw.slice(arrowIndex + 4);
        })
        .filter(Boolean);
    } catch {
      if (attempt < 2) Bun.sleepSync(5);
    }
  }
  return [];
}
