import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import * as ts from "typescript/ast";
import type { AppProgram } from "#src/capabilities/enforcement/application/compiler.ts";
import { hasEntry } from "#src/capabilities/enforcement/application/entry-point.ts";
import { TEST_PATH } from "#src/capabilities/enforcement/application/trap-rules.ts";
import { PROJECT_RULES } from "#src/capabilities/enforcement/domain/project-rules.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

/** Files that can name another one without importing it: settings, pages, scripts, build files. */
const NAMING_FILE = /(?:\.(?:json|jsonc|html|ya?ml|toml|sh|tsx?|[cm]?js)|(?:^|\/)(?:Dockerfile|Makefile|Procfile))$/;

/** Whoever loads a file by its default export is a framework, and it finds the file by its place. */
function isForFramework(source: ts.SourceFile): boolean {
  return source.statements.some(
    (statement) =>
      ts.isExportAssignment(statement) ||
      (ts.canHaveModifiers(statement) &&
        statement.getModifiers()?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) === true),
  );
}

/**
 * Whole files that nobody imports and nobody names. It is only asked where the
 * project says how it is started: elsewhere nobody knows what the ways in are.
 */
export function spareFiles(
  app: AppProgram,
  root: string,
  sourceFiles: readonly string[],
  files: readonly string[],
): CheckDiagnostic[] {
  const packages = files.filter((file) => posix.basename(file) === "package.json");
  const isStarted = packages.some((file) =>
    hasEntry(readFileSync(join(root, file), "utf8"), posix.dirname(file), sourceFiles),
  );
  if (!isStarted) return [];
  const imported = new Set(app.imports.map((entry) => entry.target));
  const alone = sourceFiles.filter((file) => {
    const source = app.sources.get(file);
    const isShipped = /(?:^|\/)src\//.test(file) && !TEST_PATH.test(file) && !imported.has(file);
    return isShipped && source !== undefined && !isForFramework(source);
  });
  if (alone.length === 0) return [];
  const texts = files
    .filter((file) => NAMING_FILE.test(file))
    .map((file) => ({ file, text: app.sources.get(file)?.text ?? readFileSync(join(root, file), "utf8") }));
  const { id, message, fixRecipe } = PROJECT_RULES.spareFile;
  return alone
    .filter((file) => {
      const name = posix.basename(file).replace(/\.tsx?$/, "");
      const written = new RegExp(`[/"'\`]${RegExp.escape(name)}(?:\\.[cm]?[jt]sx?)?["'\`\\s,)]`);
      return !texts.some((entry) => entry.file !== file && written.test(entry.text));
    })
    .map((file) => ({ ruleId: id, file, line: 1, column: 1, message, fixRecipe }));
}
