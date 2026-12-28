import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { hasOwnTools, ownToolsFolder } from "#src/shared/own-tools.ts";

/** The programs and files the check needs besides its own code. */
export interface ProgramFiles {
  /** The newest TypeScript for this machine: one native program with the language's own types next to it. */
  readonly nativeCompiler: string;
  /** The types of Bun, for a project that has not installed them. */
  readonly bunTypes: string;
  readonly formatter: string;
  readonly formatterSettings: string;
}

/** Where each of them lies among the packages this Conductor was installed with. */
export function installedProgramFiles(): ProgramFiles {
  const ending = process.platform === "win32" ? ".exe" : "";
  const platform = `${process.platform}-${process.arch}`;
  const folderOf = (name: string, from: string) => dirname(Bun.resolveSync(`${name}/package.json`, from));
  const compiler = folderOf(`@typescript/typescript-${platform}`, folderOf("typescript", import.meta.dir));
  const formatter = folderOf(`@biomejs/cli-${platform}`, folderOf("@biomejs/biome", import.meta.dir));
  return {
    nativeCompiler: join(compiler, "lib", `tsc${ending}`),
    bunTypes: folderOf("@types/bun", import.meta.dir),
    formatter: join(formatter, `biome${ending}`),
    formatterSettings: join(import.meta.dir, "..", "domain", "formatter.json"),
  };
}

/** The same inside a Conductor that is one file: it carries them along. */
function carriedProgramFiles(folder: string): ProgramFiles {
  const ending = process.platform === "win32" ? ".exe" : "";
  return {
    nativeCompiler: join(folder, "compiler", `tsc${ending}`),
    bunTypes: join(folder, "types", "node_modules", "@types", "bun"),
    formatter: join(folder, `biome${ending}`),
    formatterSettings: join(folder, "formatter.json"),
  };
}

export function programFiles(): ProgramFiles {
  return hasOwnTools() ? carriedProgramFiles(ownToolsFolder()) : installedProgramFiles();
}

/** The folders and files a Conductor in one file has to carry, by where they lie in it. */
export function filesToCarry(): ReadonlyMap<string, string> {
  const { nativeCompiler, bunTypes, formatter, formatterSettings } = installedProgramFiles();
  const packagesFolder = join(bunTypes, "..", "..");
  const packageNames = ["@types/bun", "bun-types", "@types/node", "undici-types"];
  const missing = packageNames.filter((name) => !existsSync(join(packagesFolder, name, "package.json")));
  if (missing.length > 0) throw new Error(`not installed next to each other: ${missing.join(", ")}`);
  return new Map([
    ["compiler", dirname(nativeCompiler)],
    ...packageNames.map((name): [string, string] => [`types/node_modules/${name}`, join(packagesFolder, name)]),
    [process.platform === "win32" ? "biome.exe" : "biome", formatter],
    ["formatter.json", formatterSettings],
  ]);
}
