import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bubblewrapArgs, bubblewrapProgram } from "#src/shared/closed-box/linux-box.ts";
import {
  listeningPorts,
  PROGRAM_PATHS,
  type SandboxSpec,
  sandboxedCommand,
  sandboxProfile,
} from "#src/shared/closed-box/sandbox-profile.ts";
import { GIT } from "#src/shared/git.ts";
import { stateHome, workspaceKey } from "#src/shared/state-dir.ts";

/**
 * A command that belongs to the project: its tests, its checks, its package
 * installs. Whoever wrote the code wrote what it runs, so it gets no more than it needs: the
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
  /** The project whose downloaded packages it may use, where the command runs in a copy that has no name of its own. */
  readonly packagesOf?: string | undefined;
  /** Folders outside the project it may read, such as the packages its copy is linked to. */
  readonly readPaths?: readonly string[] | undefined;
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

/** Packages downloaded for a project are kept for its next command, apart from those of every other project. */
function packageCacheOf(projectPath: string): string {
  const cacheDir = join(stateHome(), "packages", workspaceKey(projectPath));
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
    // Scripts and tests of a project start `bun` by its name.
    const programDir = join(homeDir, "bin");
    mkdirSync(programDir);
    symlinkSync(process.execPath, join(programDir, "bun"));
    const { packagesOf } = spec;
    const cacheDir = packageCacheOf(
      packagesOf === undefined ? projectPath : (projectPathOf(packagesOf) ?? realpathSync(packagesOf)),
    );
    const env: Record<string, string> = {
      HOME: homeDir,
      TMPDIR: scratchDir,
      PATH: [programDir, ...PROGRAM_PATHS].join(":"),
      // Inside a Conductor that is one file this starts the Bun it is made of.
      ...(Bun.isStandaloneExecutable ? { BUN_BE_BUN: "1" } : {}),
      LANG: "en_US.UTF-8",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      BUN_INSTALL_CACHE_DIR: cacheDir,
    };
    for (const name of PROXY_NAMES) {
      const setting = process.env[name];
      if (setting !== undefined) env[name] = setting;
    }
    for (const [name, setting] of Object.entries(spec.env ?? {})) env[name] = setting;
    const profilePath = join(homeDir, "profile.sb");
    const box: SandboxSpec = {
      readPaths: [projectPath, realpathSync(process.execPath), ...(spec.readPaths ?? [])],
      writePaths: [rootPath, homeDir, cacheDir],
      listedPaths: (spec.readPaths ?? []).map((path) => dirname(path)),
      keptPaths: [join(projectPath, ".git"), join(rootPath, ".git"), profilePath],
      // Whoever wrote the code wrote what runs here, and the web is open to it: it gets no key either.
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
