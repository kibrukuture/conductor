import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { libsFor } from "#src/capabilities/enforcement/domain/compiler-options.ts";
import { asRecord, parseJson } from "#src/shared/core.ts";

/** What an app runs on. It decides which names exist: a server has no `document`, a phone has neither that nor Bun. */
export type AppKind = "server" | "browser" | "phone";

/** One package of the project, judged for what it is. */
export interface ProjectApp {
  /** Its folder, `""` for the project itself. */
  readonly folder: string;
  readonly kind: AppKind;
  readonly sourceFiles: readonly string[];
  readonly libs: readonly string[];
  /** Whether Bun's own names exist there. */
  readonly hasBun: boolean;
}

const PHONE_PACKAGES: readonly string[] = ["react-native", "expo"];
const BUN_USE = /\bfrom\s+["']bun(?::[a-z]+)?["']|\bBun\.[a-zA-Z]|["']bun:[a-z]+["']/;

/** The folder of the nearest package.json above a file; `""` when only the project itself has one. */
function folderOf(file: string, folders: ReadonlySet<string>): string {
  let folder = posix.dirname(file);
  while (folder !== "." && !folders.has(folder)) folder = posix.dirname(folder);
  return folder === "." ? "" : folder;
}

function kindOf(packageText: string, files: readonly string[]): AppKind {
  const fields = asRecord(parseJson(packageText));
  const packages = { ...asRecord(fields?.["dependencies"]), ...asRecord(fields?.["devDependencies"]) };
  if (PHONE_PACKAGES.some((name) => name in packages)) return "phone";
  return libsFor(files).includes("DOM") ? "browser" : "server";
}

/**
 * The packages of a project. Each is judged with its own packages and its own
 * names, so what one app brings along can neither hide nor cause a mistake in another.
 */
export function readApps(root: string, sourceFiles: readonly string[], files: readonly string[]): ProjectApp[] {
  const packageFiles = files.filter((file) => posix.basename(file) === "package.json");
  const folders = new Set(packageFiles.map((file) => posix.dirname(file)).filter((folder) => folder !== "."));
  const filesByFolder = Map.groupBy(files, (file) => folderOf(file, folders));
  const sourcesByFolder = Map.groupBy(sourceFiles, (file) => folderOf(file, folders));
  return [...sourcesByFolder]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([folder, sources]) => {
      const packageFile = posix.join(folder, "package.json");
      const packageText = packageFiles.includes(packageFile) ? readFileSync(join(root, packageFile), "utf8") : "";
      const ownFiles = filesByFolder.get(folder) ?? [];
      const kind = kindOf(packageText, ownFiles);
      const usesBun = () => sources.some((file) => BUN_USE.test(readFileSync(join(root, file), "utf8")));
      return {
        folder,
        kind,
        sourceFiles: sources,
        libs: kind === "phone" ? ["ESNext"] : libsFor(ownFiles),
        hasBun: kind !== "phone" || usesBun(),
      };
    });
}
