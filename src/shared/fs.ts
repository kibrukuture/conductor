import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { ConductorError } from "./core";

/** Resolves a workspace-relative path and refuses anything that escapes the root. */
export function resolveInside(root: string, relative: string): string {
  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const target = resolve(realRoot, relative);
  const realTarget = existsSync(target) ? realpathSync(target) : target;
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new ConductorError("policy_denied", `path escapes workspace root: ${relative}`);
  }
  return realTarget;
}
