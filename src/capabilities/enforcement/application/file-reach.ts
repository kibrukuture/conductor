import { join, relative, sep } from "node:path";
import type { Node, Program } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { importedPath } from "#src/capabilities/enforcement/application/trap-rules.ts";

/** Every file the program read that is the project's own, files of other apps included. */
export function ownFilesOf(program: Program, root: string): string[] {
  return program
    .getSourceFiles()
    .map((source) => relative(root, source.fileName).split(sep).join("/"))
    .filter((file) => !file.startsWith("../") && !file.includes("node_modules/"));
}

/** Which project files each file imports, as the compiler resolves it. */
export function importsByFile(program: Program, root: string): Map<string, string[]> {
  const options = program.getCompilerOptions();
  const known = new Set(program.getSourceFiles().map((source) => source.fileName));
  return new Map(
    ownFilesOf(program, root).map((file) => {
      const source = program.getSourceFile(join(root, file));
      const targets: string[] = [];
      const visit = (node: Node): void => {
        const path = importedPath(node);
        if (path && ts.isStringLiteralLike(path)) {
          const target = ts.resolveModuleName(path.text, join(root, file), options, ts.sys).resolvedModule;
          const isOwn = target && known.has(target.resolvedFileName) && !target.isExternalLibraryImport;
          if (isOwn) targets.push(relative(root, target.resolvedFileName).split(sep).join("/"));
        }
        ts.forEachChild(node, visit);
      };
      if (source) visit(source);
      return [file, targets];
    }),
  );
}

/** The file itself and every file it reaches through imports, sorted. */
export function reachOf(file: string, imports: ReadonlyMap<string, readonly string[]>): string[] {
  const reached = new Set([file]);
  const waiting = [file];
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    for (const target of imports.get(next) ?? []) {
      if (reached.has(target)) continue;
      reached.add(target);
      waiting.push(target);
    }
  }
  return [...reached].toSorted();
}

/** The files that a change in `changed` can alter the judgement of. */
export function dependentsOf(changed: ReadonlySet<string>, imports: ReadonlyMap<string, readonly string[]>): string[] {
  return [...imports.keys()].filter((file) => reachOf(file, imports).some((reached) => changed.has(reached)));
}
