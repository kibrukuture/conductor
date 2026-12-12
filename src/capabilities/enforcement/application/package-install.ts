import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { asRecord } from "#src/shared/core.ts";

/** A registry that answers needs seconds; one that does not must not hold the check. */
const INSTALL_TIMEOUT_MS = 2 * 60_000;

/** What the installer may see: never the rest of Conductor's environment, which holds keys. */
const INSTALL_ENV_NAMES = ["PATH", "HOME", "TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"] as const;

function declaredPackages(path: string): string[] {
  let body: unknown;
  try {
    body = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  const bodyRecord = asRecord(body);
  if (!bodyRecord) return [];
  return ["dependencies", "devDependencies"].flatMap((key) => {
    return Object.keys(asRecord(bodyRecord[key]) ?? {});
  });
}

/** Whether `packageDir` resolves every name, from its own node_modules or a parent's up to the root. */
function hasPackages(root: string, packageDir: string, names: readonly string[]): boolean {
  const dirs = [packageDir];
  while (dirs[dirs.length - 1] !== ".") dirs.push(dirname(dirs[dirs.length - 1] ?? "."));
  return names.every((name) => dirs.some((dir) => existsSync(join(root, dir, "node_modules", name))));
}

/**
 * Gives the checked tree the packages its package.json files declare, for type
 * declarations only: no package script ever runs. The project's installed
 * node_modules are linked when they hold every declared package. They often do
 * not: the agent installs in its own worktree, which is gone by now, so a new
 * dependency exists nowhere else. Then Conductor installs them itself.
 *
 * Returns why the packages could not be installed, or null.
 */
export function providePackages(root: string, checkRoot: string, packageFiles: readonly string[]): string | null {
  const packageDirs = packageFiles.map((path) => dirname(path)).sort((a, b) => a.length - b.length);
  for (const packageDir of packageDirs) {
    const names = declaredPackages(join(checkRoot, packageDir, "package.json"));
    if (names.length === 0 || hasPackages(checkRoot, packageDir, names)) continue;
    const installedDir = join(root, packageDir, "node_modules");
    const checkedDir = join(checkRoot, packageDir, "node_modules");
    if (existsSync(installedDir) && !existsSync(checkedDir) && hasPackages(root, packageDir, names)) {
      symlinkSync(installedDir, checkedDir);
      continue;
    }
    const env: Record<string, string> = {};
    for (const name of INSTALL_ENV_NAMES) {
      const setting = process.env[name];
      if (setting !== undefined) env[name] = setting;
    }
    const run = Bun.spawnSync([process.execPath, "install", "--ignore-scripts"], {
      cwd: join(checkRoot, packageDir),
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: INSTALL_TIMEOUT_MS,
    });
    if (run.exitCode !== 0) {
      const detail = run.exitCode === null ? "the install timed out" : run.stderr.toString().trim().slice(-1500);
      return `${join(packageDir, "package.json")}: ${detail}`;
    }
  }
  return null;
}
