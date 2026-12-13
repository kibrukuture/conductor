import { GIT } from "#src/shared/git.ts";

const IMPORT_LINE = /(?:from|import)\s*\(?\s*["']([^"']+)["']/;

/** The part of an import that names the file, however it was written: `@/lib/sum`, `../lib/sum.ts`, `#src/lib/sum`. */
function fileKey(path: string): string {
  return path
    .replace(/^(?:\.{1,2}\/)+|^[@~]\/|^#(?:src|root)\//, "")
    .replace(/\.(?:[cm]?[jt]sx?)$/, "")
    .replace(/\/index$/, "");
}

/**
 * How many imports may lead to each file of a commit. It only decides what is
 * cleaned first, so reading the import lines is enough; nothing is compiled.
 */
export function countImporters(root: string, ref: string, files: readonly string[]): ReadonlyMap<string, number> {
  const search = Bun.spawnSync(
    [...GIT, "-C", root, "grep", "-hE", "(from|import) *\\(? *[\"']", ref, "--", "*.ts", "*.tsx", "*.js", "*.jsx"],
    { stdout: "pipe", stderr: "ignore" },
  );
  const keyCounts = new Map<string, number>();
  for (const line of search.stdout.toString().split("\n")) {
    const path = IMPORT_LINE.exec(line)?.[1];
    if (path !== undefined) keyCounts.set(fileKey(path), (keyCounts.get(fileKey(path)) ?? 0) + 1);
  }
  return new Map(
    files.map((file) => {
      const parts = fileKey(file).split("/");
      const total = parts.reduce((sum, _part, index) => sum + (keyCounts.get(parts.slice(index).join("/")) ?? 0), 0);
      return [file, total];
    }),
  );
}
