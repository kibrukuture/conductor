import { posix } from "node:path";
import type { ProjectFiles } from "#src/capabilities/proofs/application/project-files.ts";
import { asRecord, parseJson } from "#src/shared/core.ts";

/**
 * Every file that can change what a function answers. In one large project a proof needs 49 of
 * 2,929 files: whatever is not among them can't spoil it, so it is neither
 * copied nor is the proof asked again when it changes.
 */
export interface CodeReach {
  readonly paths: ReadonlySet<string>;
  /** False when an import leads somewhere that can't be followed: then only the whole project will do. */
  readonly isComplete: boolean;
}

const SOURCE = /\.tsx?$/;
const ENDINGS = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"] as const;
/** What decides which packages there are, and how the code is read. */
const SETTINGS = ["package.json", "tsconfig.json", "bun.lock"] as const;

function packageFolders(path: string, project: ProjectFiles): string[] {
  const folders: string[] = [];
  for (let folder = posix.dirname(path); ; folder = posix.dirname(folder)) {
    if (project.paths.has(posix.join(folder, "package.json"))) folders.push(folder);
    if (folder === ".") return folders;
  }
}

function fieldsOf(project: ProjectFiles, folder: string): Record<string, unknown> {
  return asRecord(parseJson(project.text(posix.join(folder, "package.json")) ?? "")) ?? {};
}

function existing(project: ProjectFiles, path: string): string | null {
  return ENDINGS.map((ending) => `${path}${ending}`).find((name) => project.paths.has(name)) ?? null;
}

/** `#src/a.ts` by the `imports` of the package the file lies in. The longest pattern that fits wins, as in Bun. */
function mappedPath(project: ProjectFiles, folder: string, name: string): string | null {
  const patterns = Object.entries(asRecord(fieldsOf(project, folder)["imports"]) ?? {});
  const fitting = patterns
    .flatMap(([pattern, target]) => {
      const [start = "", end = ""] = pattern.split("*");
      const isFitting = pattern.includes("*") ? name.startsWith(start) && name.endsWith(end) : name === pattern;
      return isFitting && typeof target === "string" ? [{ start, end, target }] : [];
    })
    .toSorted((a, b) => b.start.length - a.start.length);
  for (const { start, end, target } of fitting) {
    const middle = name.slice(start.length, name.length - end.length);
    const path = existing(project, posix.join(folder, target.replaceAll("*", middle)));
    if (path !== null) return path;
  }
  return null;
}

function importsIn(text: string): readonly string[] | null {
  try {
    return new Bun.Transpiler({ loader: "tsx" }).scanImports(text).map(({ path }) => path);
  } catch {
    // Code that can't be read is asked as it is, and says so itself.
    return null;
  }
}

/** The packages that are written in this project: their code lies here, and not among what is installed. */
function ownPackageNames(project: ProjectFiles): ReadonlySet<string> {
  const files = [...project.paths].filter((path) => posix.basename(path) === "package.json" && path !== "package.json");
  return new Set(files.map((path) => String(fieldsOf(project, posix.dirname(path))["name"])));
}

export function reachOfCode(project: ProjectFiles, start: string): CodeReach {
  const paths = new Set([start]);
  const ownNames = ownPackageNames(project);
  let isComplete = project.paths.has(start);
  const waiting = [start];
  for (let path = waiting.pop(); path !== undefined; path = waiting.pop()) {
    const folders = packageFolders(path, project);
    for (const name of SETTINGS) {
      for (const folder of folders)
        if (project.paths.has(posix.join(folder, name))) paths.add(posix.join(folder, name));
    }
    if (!SOURCE.test(path)) continue;
    const names = importsIn(project.text(path) ?? "");
    if (names === null) isComplete = false;
    for (const name of names ?? []) {
      const isInside = name.startsWith("#") || name.startsWith(".");
      if (!isInside) {
        if ([...ownNames].some((own) => name === own || name.startsWith(`${own}/`))) isComplete = false;
        continue;
      }
      const target = name.startsWith("#")
        ? mappedPath(project, folders[0] ?? ".", name)
        : existing(project, posix.join(posix.dirname(path), name));
      if (target === null) isComplete = false;
      else if (!paths.has(target)) {
        paths.add(target);
        waiting.push(target);
      }
    }
  }
  return { paths, isComplete };
}
