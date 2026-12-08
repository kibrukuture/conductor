import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import type { WorkspaceManifest } from "#src/runtime/runtime/types.ts";
import { ConductorError } from "#src/shared/core.ts";

export function materializeManifest(manifest: WorkspaceManifest, baseDir: string): WorkspaceManifest {
  // Compare real paths even when the target does not exist yet: /var is a
  // symlink to /private/var on macOS, and a naive resolve() would mismatch.
  const realOf = (path: string): string => {
    let current = resolve(path);
    const segments: string[] = [];
    while (!existsSync(current)) {
      const parent = dirname(current);
      if (parent === current) break;
      segments.unshift(current.slice(parent.length).replace(/^\//, ""));
      current = parent;
    }
    return [existsSync(current) ? realpathSync(current) : current, ...segments].join(sep);
  };
  const base = realOf(baseDir);
  const inside = (candidate: string): string => {
    const real = realOf(resolve(base, candidate));
    if (real !== base && !real.startsWith(base + sep)) {
      throw new ConductorError("policy_denied", `path escapes the workspace base: ${candidate}`);
    }
    return real;
  };
  const root = inside(manifest.rootPath);
  mkdirSync(root, { recursive: true });
  for (const file of manifest.files ?? []) {
    const path = inside(resolve(root, file));
    mkdirSync(dirname(path), { recursive: true });
  }
  for (const mount of manifest.mounts ?? []) {
    inside(resolve(root, mount.target));
  }
  return { ...manifest, rootPath: root };
}

/** A run that is active in the database, so polling does not depend on process memory. */
