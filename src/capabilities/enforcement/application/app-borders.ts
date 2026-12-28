import type { Node } from "typescript/ast";
import * as ts from "typescript/ast";
import type { AppProgram } from "#src/capabilities/enforcement/application/compiler.ts";
import { TEST_PATH } from "#src/capabilities/enforcement/application/trap-rules.ts";

/** Stands for every name of a file, when another app takes the file whole. */
const WHOLE_FILE = "*";

/** The names an import or export asks for, or the whole file. */
function askedNames(node: Node): string[] {
  if (ts.isImportDeclaration(node)) {
    const bindings = node.importClause?.namedBindings;
    if (!bindings) return [];
    return ts.isNamedImports(bindings)
      ? bindings.elements.map((element) => (element.propertyName ?? element.name).text)
      : [WHOLE_FILE];
  }
  if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
    return node.exportClause.elements.map((element) => (element.propertyName ?? element.name).text);
  }
  return [WHOLE_FILE];
}

/** What apps use of each other. Each app is judged alone, and this is all it has to know of the rest. */
export interface AppBorders {
  isUsedElsewhere(file: string, name: string): boolean;
}

export function readAppBorders(
  apps: readonly { readonly folder: string; readonly sourceFiles: readonly string[]; readonly program: AppProgram }[],
): AppBorders {
  const used = new Set<string>();
  const folderByFile = new Map(apps.flatMap((app) => app.sourceFiles.map((file) => [file, app.folder] as const)));
  for (const app of apps) {
    for (const { from, importing, target } of app.program.imports) {
      const isOwn = folderByFile.get(from) === app.folder && !TEST_PATH.test(from);
      const isCrossing = isOwn && folderByFile.has(target) && folderByFile.get(target) !== app.folder;
      if (isCrossing) for (const name of askedNames(importing)) used.add(`${target}#${name}`);
    }
  }
  return {
    isUsedElsewhere: (file, name) => used.has(`${file}#${name}`) || used.has(`${file}#${WHOLE_FILE}`),
  };
}
