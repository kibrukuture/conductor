import { join, relative, sep } from "node:path";
import type { Node, SourceFile } from "typescript-compiler";
import * as ts from "typescript-compiler";
import type { ProjectApp } from "#src/capabilities/enforcement/application/project-apps.ts";
import { importedPath, TEST_PATH } from "#src/capabilities/enforcement/application/trap-rules.ts";
import { COMPILER_OPTIONS } from "#src/capabilities/enforcement/domain/compiler-options.ts";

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
  root: string,
  apps: readonly ProjectApp[],
  sources: ReadonlyMap<string, SourceFile>,
): AppBorders {
  const used = new Set<string>();
  const folderByFile = new Map(apps.flatMap((app) => app.sourceFiles.map((file) => [file, app.folder] as const)));
  const { options } = ts.convertCompilerOptionsFromJson(COMPILER_OPTIONS, root);
  // With one app there is no border.
  const crossing = apps.length > 1 ? [...sources] : [];
  for (const [file, source] of crossing) {
    if (TEST_PATH.test(file)) continue;
    const visit = (node: Node): void => {
      const path = importedPath(node);
      if (path && ts.isStringLiteralLike(path)) {
        const target = ts.resolveModuleName(path.text, join(root, file), options, ts.sys).resolvedModule;
        const targetFile = target ? relative(root, target.resolvedFileName).split(sep).join("/") : "";
        const isCrossing = folderByFile.has(targetFile) && folderByFile.get(targetFile) !== folderByFile.get(file);
        if (isCrossing) for (const name of askedNames(node)) used.add(`${targetFile}#${name}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return {
    isUsedElsewhere: (file, name) => used.has(`${file}#${name}`) || used.has(`${file}#${WHOLE_FILE}`),
  };
}
