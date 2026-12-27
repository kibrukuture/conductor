import { dirname, join } from "node:path";

/** Where the programs and files that the check itself needs lie. */

/** The newest TypeScript for this machine: one native program with the language's own types next to it. */
export function nativeCompilerPath(): string {
  const packageName = `@typescript/typescript-${process.platform}-${process.arch}`;
  const entryPath = Bun.resolveSync("typescript/package.json", import.meta.dir);
  const packagePath = Bun.resolveSync(`${packageName}/package.json`, dirname(entryPath));
  return join(dirname(packagePath), "lib", process.platform === "win32" ? "tsc.exe" : "tsc");
}

/** The types of Bun, for a project that has not installed them. */
export function bunTypesPath(): string {
  return dirname(Bun.resolveSync("@types/bun/package.json", import.meta.dir));
}
