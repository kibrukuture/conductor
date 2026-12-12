import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { git } from "#src/capabilities/truth/index.ts";
import { isInside, stateHome } from "#src/shared/state-dir.ts";

const SHARED_FOLDER_NAME = "conductor-projects";

/**
 * The folder Conductor works in when it is opened in `cwd`. It opens
 * everywhere: inside a git project that is the whole project, and in the home
 * folder, which holds everything the owner has and Conductor's own state, it is
 * a folder of its own.
 */
export function projectFolder(cwd: string, env: Readonly<Record<string, string | undefined>>): string {
  const dir = resolve(cwd);
  const homeDir = env["HOME"]?.trim() || homedir();
  const isHomePath = (path: string) =>
    isInside(path, homeDir) || isInside(path, stateHome(env)) || isInside(stateHome(env), path);
  if (isHomePath(dir)) {
    const sharedDir = join(homeDir, SHARED_FOLDER_NAME);
    mkdirSync(sharedDir, { recursive: true });
    return sharedDir;
  }
  const topLevel = git(dir, ["rev-parse", "--show-toplevel"]);
  if (topLevel.code !== 0 || !topLevel.stdout || isHomePath(topLevel.stdout)) return dir;
  return realpathSync(topLevel.stdout) === realpathSync(dir) ? dir : topLevel.stdout;
}
