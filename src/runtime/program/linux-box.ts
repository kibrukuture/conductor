import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isKeyFile, type SandboxSpec } from "#src/runtime/program/sandbox-profile.ts";
import { ConductorError } from "#src/shared/core.ts";

/** Where a person's or a program's own files lie. The system and its tools stay readable, as on a Mac. */
const CLOSED_FOLDERS = ["/home", "/root", "/tmp", "/var/tmp", "/mnt", "/media", "/srv", "/run/user"];
const SEARCH_DEPTH = 6;

/** The key files below a folder. What packages bring along is no key of the owner's. */
function keyFilesIn(path: string, depth = SEARCH_DEPTH): string[] {
  if (depth === 0 || !existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = join(path, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" || entry.name === ".git" ? [] : keyFilesIn(entryPath, depth - 1);
    }
    return isKeyFile(entryPath) ? [entryPath] : [];
  });
}

/**
 * The same closed box on Linux, made by bubblewrap: the system can be read, the
 * folders of the work are there, and everything else of the machine's owner is
 * simply absent. Later options cover earlier ones, so the order matters.
 */
export function bubblewrapArgs(program: string, spec: SandboxSpec, args: readonly string[]): string[] {
  const bind = (option: string, paths: readonly string[]) =>
    paths.filter((path) => existsSync(path)).flatMap((path) => [option, path, path]);
  const keyFiles = spec.closeKeysIn.flatMap((path) => keyFilesIn(path));
  return [
    program,
    "--die-with-parent",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--new-session",
    ...["--ro-bind", "/", "/"],
    ...["--dev", "/dev"],
    ...["--proc", "/proc"],
    ...CLOSED_FOLDERS.filter((path) => existsSync(path) && !lstatSync(path).isSymbolicLink()).flatMap((path) => [
      "--tmpfs",
      path,
    ]),
    ...bind("--ro-bind", spec.readPaths),
    ...bind("--bind", spec.writePaths),
    ...bind("--ro-bind", spec.keptPaths),
    ...keyFiles.flatMap((path) => ["--ro-bind", "/dev/null", path]),
    "--",
    ...args,
  ];
}

/** The program that makes the box, or a refusal that says how to get it. */
export function bubblewrapProgram(): string {
  const program = Bun.which("bwrap", { PATH: "/usr/bin:/bin:/usr/local/bin" });
  if (program) return program;
  throw new ConductorError(
    "policy_denied",
    "a project's commands run only in a closed box, and on Linux that needs bubblewrap: install the package `bubblewrap`",
  );
}
