import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readWorkFiles } from "#src/capabilities/enforcement/index.ts";
import { ConductorError } from "#src/shared/core.ts";
import { GIT } from "#src/shared/git.ts";

/** The files of a project, in its folder or at a commit. */
export interface ProjectFiles {
  readonly root: string;
  /** The commit, or null for the folder as it lies there now. */
  readonly commit: string | null;
  readonly paths: ReadonlySet<string>;
  bytes(path: string): Uint8Array | null;
  text(path: string): string | null;
}

function gitBytes(root: string, args: readonly string[]): Uint8Array | null {
  const run = Bun.spawnSync([...GIT, "-C", root, ...args], { stdout: "pipe", stderr: "ignore" });
  return run.exitCode === 0 ? run.stdout : null;
}

/** Each file is read once, however many proofs ask for it. */
function keeping(
  base: Pick<ProjectFiles, "root" | "commit" | "paths">,
  read: (path: string) => Uint8Array | null,
): ProjectFiles {
  const known = new Map<string, Uint8Array | null>();
  const bytes = (path: string): Uint8Array | null => {
    if (!base.paths.has(path)) return null;
    const kept = known.get(path);
    if (kept !== undefined) return kept;
    const fresh = read(path);
    known.set(path, fresh);
    return fresh;
  };
  const text = (path: string): string | null => {
    const found = bytes(path);
    return found === null ? null : new TextDecoder().decode(found);
  };
  return { ...base, bytes, text };
}

const LINK_MODE = "120000";

export function filesAtCommit(root: string, commit: string): ProjectFiles {
  const listing = gitBytes(root, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (listing === null) throw new ConductorError("invalid_input", `there is no commit ${commit}`);
  const entries = new TextDecoder().decode(listing).split("\0").filter(Boolean);
  const paths = entries.filter((line) => !line.startsWith(LINK_MODE)).map((line) => line.slice(line.indexOf("\t") + 1));
  return keeping({ root, commit, paths: new Set(paths) }, (path) => gitBytes(root, ["show", `${commit}:${path}`]));
}

export function filesInFolder(root: string): ProjectFiles {
  const paths = readWorkFiles(root)?.files ?? [];
  return keeping({ root, commit: null, paths: new Set(paths) }, (path) => {
    const place = join(root, path);
    return lstatSync(place, { throwIfNoEntry: false })?.isFile() ? readFileSync(place) : null;
  });
}

/** Every file that is there, gone or written on since. Git knows, so none of them has to be read. */
export function changedSince(before: ProjectFiles, now: ProjectFiles): ReadonlySet<string> {
  if (before.commit === null)
    throw new ConductorError("internal", "a folder has no changes of its own to compare with");
  const range = now.commit === null ? [before.commit] : [before.commit, now.commit];
  const listing = gitBytes(now.root, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", ...range]);
  if (listing === null) throw new ConductorError("conflict", "git can't say what has changed");
  const changed = new TextDecoder().decode(listing).split("\0").filter(Boolean);
  const added = [...now.paths].filter((path) => !before.paths.has(path));
  return new Set([...changed, ...added]);
}

/** The files of before, taken from now wherever nothing has changed: git is slow when it is asked for one file at a time. */
export function sharingFiles(before: ProjectFiles, now: ProjectFiles, changed: ReadonlySet<string>): ProjectFiles {
  return keeping(before, (path) => (changed.has(path) ? before.bytes(path) : now.bytes(path)));
}
