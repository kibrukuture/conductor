import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

/**
 * Where Conductor keeps what it remembers. It is never inside a project, because
 * whoever works there could change it. Only the owner's environment can move it
 * (CONDUCTOR_STATE_HOME).
 */
export function stateHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const explicit = env["CONDUCTOR_STATE_HOME"]?.trim();
  if (explicit) return resolve(explicit);
  const homeDir = env["HOME"]?.trim() || homedir();
  if (process.platform === "darwin") return join(homeDir, "Library", "Application Support", "Conductor");
  const xdgState = env["XDG_STATE_HOME"]?.trim();
  return join(xdgState ? resolve(xdgState) : join(homeDir, ".local", "state"), "conductor");
}

/**
 * The real path, resolved through the nearest folder that exists, so a path
 * not created yet still compares correctly across symlinks (/var on macOS).
 */
function realOrResolved(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return absolute;
    existing = parent;
  }
  return join(realpathSync(existing), relative(existing, absolute));
}

/** A stable, readable folder name for one workspace: its name and a hash of its real path. */
export function workspaceKey(workspaceRoot: string): string {
  const realRoot = realOrResolved(workspaceRoot);
  const digest = new Bun.CryptoHasher("sha256").update(realRoot).digest("hex").slice(0, 16);
  const label =
    basename(realRoot)
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, 40) || "workspace";
  return `${label}-${digest}`;
}
