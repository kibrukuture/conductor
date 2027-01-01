import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { workCommit, writeCommit } from "#src/capabilities/enforcement/index.ts";
import type { ProjectFiles } from "#src/capabilities/proofs/application/project-files.ts";
import { PROOFS_FOLDER, proofNameOf } from "#src/capabilities/proofs/domain/proof.ts";
import { ConductorError } from "#src/shared/core.ts";

/** A folder in which the code is asked. Nothing of the project itself is touched. */
export interface CodeCopy {
  readonly folder: string;
  /** The installed packages it is linked to. */
  readonly packageFolders: readonly string[];
  close(): void;
}

function installedFolders(root: string, paths: Iterable<string>): { readonly folder: string; readonly at: string }[] {
  const folders = [...paths].filter((path) => posix.basename(path) === "package.json").map((path) => dirname(path));
  return [...new Set([".", ...folders])].flatMap((folder) => {
    const installed = join(root, folder, "node_modules");
    return existsSync(installed) ? [{ folder, at: realpathSync(installed) }] : [];
  });
}

function newFolder(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "conductor-ask-")));
}

function withPackages(root: string, folder: string, paths: Iterable<string>): CodeCopy {
  const installed = installedFolders(root, paths);
  for (const one of installed) {
    mkdirSync(join(folder, one.folder), { recursive: true });
    symlinkSync(one.at, join(folder, one.folder, "node_modules"));
  }
  const close = () => rmSync(folder, { recursive: true, force: true });
  return { folder, packageFolders: installed.map(({ at }) => at), close };
}

/** Only the files that count, which takes milliseconds. `instead` puts other text in the place of some. */
export function copySome(
  project: ProjectFiles,
  paths: ReadonlySet<string>,
  instead: ReadonlyMap<string, string> = new Map(),
): CodeCopy {
  const folder = newFolder();
  for (const path of paths) {
    const bytes = instead.get(path) ?? project.bytes(path);
    if (bytes === null || proofNameOf(path) !== null) continue;
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), bytes);
  }
  return withPackages(project.root, folder, paths);
}

/** The whole project, for code whose files can't be told from its imports. */
export function copyAll(project: ProjectFiles): CodeCopy {
  const folder = newFolder();
  const paths = writeCommit(project.root, project.commit ?? workCommit(project.root), folder);
  if (paths === null) throw new ConductorError("conflict", "git can't write out the files of the project");
  for (const path of paths) if (proofNameOf(path) !== null) rmSync(join(folder, path), { force: true });
  return withPackages(project.root, folder, paths);
}

/** Puts the proofs where they lie in the project. Code that answers differently then has looked at them. */
export function addProofs({ folder }: CodeCopy, project: ProjectFiles): void {
  mkdirSync(join(folder, PROOFS_FOLDER), { recursive: true });
  for (const path of project.paths) {
    const bytes = proofNameOf(path) === null ? null : project.bytes(path);
    if (bytes !== null) writeFileSync(join(folder, path), bytes);
  }
}
