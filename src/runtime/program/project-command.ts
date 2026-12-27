import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bubblewrapArgs, bubblewrapProgram } from "#src/runtime/program/linux-box.ts";
import {
  listeningPorts,
  PROGRAM_PATHS,
  type SandboxSpec,
  sandboxedCommand,
  sandboxProfile,
} from "#src/runtime/program/sandbox-profile.ts";
import { GIT } from "#src/shared/git.ts";
import { packageLinkPaths, stateHome, workspaceKey } from "#src/shared/state-dir.ts";

/**
 * A command that belongs to the project: its tests, its checks, its package
 * installs. The agent wrote what it runs, so it gets no more than the agent: the
 * project folder, a home folder of its own, and none of Conductor's environment.
 */
export interface ProjectCommand {
  readonly args: string[];
  readonly env: Record<string, string>;
  /** Removes the command's home folder. Call it once the command has ended. */
  close(): void;
}

export interface ProjectCommandSpec {
  readonly args: readonly string[];
  /** The folder the command may change. */
  readonly rootPath: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

/** Reaching a registry through the owner's proxy is the only thing a command needs from the owner's environment. */
const PROXY_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

/** The project a worktree belongs to: its packages are there, and its git data. */
function projectPathOf(rootPath: string): string | null {
  const run = Bun.spawnSync([...GIT, "-C", rootPath, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const gitDir = run.stdout.toString().trim();
  return run.exitCode === 0 && gitDir ? realpathSync(dirname(gitDir)) : null;
}

/**
 * Packages downloaded for a project are kept for its next command, next to
 * Conductor's other state about it. A project without state has nothing to keep.
 */
function packageCacheOf(projectPath: string): string | null {
  const stateDir = join(stateHome(), "workspaces", workspaceKey(projectPath));
  if (!existsSync(stateDir)) return null;
  const cacheDir = join(stateDir, "packages");
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  return realpathSync(cacheDir);
}

export function openProjectCommand(spec: ProjectCommandSpec): ProjectCommand {
  const rootPath = realpathSync(spec.rootPath);
  const projectPath = projectPathOf(rootPath) ?? rootPath;
  // Short on purpose: a socket in a folder with a long path cannot be opened.
  const homeDir = realpathSync(mkdtempSync("/tmp/conductor-"));
  const deleteFiles = () => rmSync(homeDir, { recursive: true, force: true });
  try {
    const scratchDir = join(homeDir, "tmp");
    mkdirSync(scratchDir);
    const cacheDir = packageCacheOf(projectPath);
    const env: Record<string, string> = {
      HOME: homeDir,
      TMPDIR: scratchDir,
      PATH: PROGRAM_PATHS.join(":"),
      LANG: "en_US.UTF-8",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      ...(cacheDir ? { BUN_INSTALL_CACHE_DIR: cacheDir } : {}),
    };
    for (const name of PROXY_NAMES) {
      const setting = process.env[name];
      if (setting !== undefined) env[name] = setting;
    }
    for (const [name, setting] of Object.entries(spec.env ?? {})) env[name] = setting;
    const profilePath = join(homeDir, "profile.sb");
    const box: SandboxSpec = {
      readPaths: [projectPath, realpathSync(process.execPath)],
      listPaths: packageLinkPaths(projectPath),
      writePaths: [rootPath, homeDir, ...(cacheDir ? [cacheDir] : [])],
      keptPaths: [join(projectPath, ".git"), join(rootPath, ".git"), profilePath],
      // The agent wrote what runs here, and the web is open to it: it gets no key either.
      closeKeysIn: [projectPath, rootPath],
      closedPorts: listeningPorts(),
    };
    if (process.platform === "linux") {
      return { args: bubblewrapArgs(bubblewrapProgram(), box, spec.args), env, close: deleteFiles };
    }
    writeFileSync(profilePath, sandboxProfile(box));
    return { args: sandboxedCommand(profilePath, spec.args), env, close: deleteFiles };
  } catch (error) {
    deleteFiles();
    throw error;
  }
}

/** The same, for a command line. */
export function openShellCommand(
  command: string,
  rootPath: string,
  env?: Readonly<Record<string, string>>,
): ProjectCommand {
  return openProjectCommand({ args: ["/bin/sh", "-c", command], rootPath, env });
}

/** The command as one shell line, for a recorder that takes a line. It brings its whole environment along. */
export function shellLineOf(command: ProjectCommand): string {
  const settings = Object.entries(command.env).map(([name, setting]) => `${name}=${setting}`);
  return ["/usr/bin/env", "-i", ...settings, ...command.args]
    .map((arg) => `'${arg.replaceAll("'", "'\\''")}'`)
    .join(" ");
}
