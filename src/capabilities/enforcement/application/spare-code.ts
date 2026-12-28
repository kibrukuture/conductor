import { readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import type { Node, SourceFile, Statement } from "typescript/ast";
import * as ts from "typescript/ast";
import { SymbolFlags } from "typescript/sync";
import type { AppBorders } from "#src/capabilities/enforcement/application/app-borders.ts";
import type { AppProgram, Question } from "#src/capabilities/enforcement/application/compiler.ts";
import { isLoadedByOthers } from "#src/capabilities/enforcement/application/entry-point.ts";
import { TEST_PATH } from "#src/capabilities/enforcement/application/trap-rules.ts";
import { PROJECT_RULES } from "#src/capabilities/enforcement/domain/project-rules.ts";
import type { CheckRule } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

interface ProjectFile {
  readonly path: string;
  readonly source: SourceFile;
}

/** Shorter bodies are alike by chance: two one-line getters are no copy. */
const COPY_MIN_WORDS = 40;

function findingAt(rule: CheckRule, file: ProjectFile, node: Node, detail: string): CheckDiagnostic {
  const position = file.source.getLineAndCharacterOfPosition(node.getStart(file.source));
  return {
    ruleId: rule.id,
    file: file.path,
    line: position.line + 1,
    column: position.character + 1,
    message: `${rule.message}: ${detail}`,
    fixRecipe: rule.fixRecipe,
  };
}

/** A word of the code and where it starts. */
interface Word {
  readonly text: string;
  readonly start: number;
}

/** A file as the compiler reads it: its words in order, without spacing and comments. */
function wordsOf(source: SourceFile): Word[] {
  const words: Word[] = [];
  const visit = (node: Node): void => {
    if (ts.isJSDoc(node)) return;
    const children = node.getChildren(source);
    if (children.length > 0) return children.forEach(visit);
    const text = node.getText(source);
    if (text) words.push({ text, start: node.getStart(source) });
  };
  visit(source);
  return words;
}

function wordsIn(words: readonly Word[], start: number, end: number): Word[] {
  const firstIndex = words.findIndex((word) => word.start >= start);
  const endIndex = words.findIndex((word) => word.start >= end);
  return firstIndex < 0 ? [] : words.slice(firstIndex, endIndex < 0 ? undefined : endIndex);
}

function bodyOf(node: Node): Node | null {
  const isWithBody =
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node);
  return isWithBody ? (node.body ?? null) : null;
}

/** Every function after the first with the same body. What lies inside a copy is not reported again. */
function copiedFunctions(files: readonly ProjectFile[]): CheckDiagnostic[] {
  const firstPlaces = new Map<string, string>();
  const findings: CheckDiagnostic[] = [];
  for (const file of files) {
    const fileWords = wordsOf(file.source);
    const visit = (node: Node): void => {
      const body = bodyOf(node);
      const words = body ? wordsIn(fileWords, body.getStart(file.source), body.end) : [];
      if (words.length >= COPY_MIN_WORDS) {
        const key = words.map((word) => word.text).join(" ");
        const firstPlace = firstPlaces.get(key);
        if (firstPlace) {
          findings.push(findingAt(PROJECT_RULES.copiedFunction, file, node, firstPlace));
          return;
        }
        const line = file.source.getLineAndCharacterOfPosition(node.getStart(file.source)).line + 1;
        firstPlaces.set(key, `${file.path}:${line}`);
      }
      node.forEachChild(visit);
    };
    visit(file.source);
  }
  return findings;
}

/** The names a statement exports where it declares them. A default export belongs to whoever loads the file. */
function exportedNames(statement: Statement): Node[] {
  const modifiers = ts.canHaveModifiers(statement) ? (statement.getModifiers() ?? []) : [];
  const kinds = new Set(modifiers.map((modifier) => modifier.kind));
  if (!kinds.has(ts.SyntaxKind.ExportKeyword) || kinds.has(ts.SyntaxKind.DefaultKeyword)) return [];
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.map((entry) => entry.name).filter((name) => ts.isIdentifier(name));
  }
  const isNamed =
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isEnumDeclaration(statement);
  return isNamed && statement.name ? [statement.name] : [];
}

/** Whether an import or export takes a file as a whole, so that no one can tell which names are used. */
function isWholeFile(importing: Node): boolean {
  if (ts.isImportDeclaration(importing)) {
    const bindings = importing.importClause?.namedBindings;
    return bindings !== undefined && ts.isNamespaceImport(bindings);
  }
  if (ts.isExportDeclaration(importing)) return !importing.exportClause || ts.isNamespaceExport(importing.exportClause);
  return true;
}

/**
 * The files whose exports can be judged: shipped code imports them by name.
 * A file nobody imports is started by someone else, and what a package hands
 * out is for others to use.
 */
function judgedFiles(
  app: AppProgram,
  root: string,
  all: readonly ProjectFile[],
  files: readonly string[],
): ProjectFile[] {
  const own = new Set(all.map((file) => file.path));
  const imports = app.imports.filter((entry) => own.has(entry.from));
  const taken = new Set(imports.filter((entry) => isWholeFile(entry.importing)).map((entry) => entry.target));
  const imported = new Set(imports.filter((entry) => !TEST_PATH.test(entry.from)).map((entry) => entry.target));
  const packages = packagesIn(root, files);
  return all.filter(
    ({ path }) =>
      imported.has(path) &&
      !taken.has(path) &&
      !TEST_PATH.test(path) &&
      !packages.some((entry) => isLoadedByOthers(entry.text, entry.directory, path)),
  );
}

/** What each name stands for, followed through imports and re-exports to where it is written, by its number. */
function originsOf(app: AppProgram, names: readonly Node[]): (number | undefined)[] {
  const symbols = app.symbolsAt(names);
  function* originOf(name: Node, index: number): Question<number | undefined> {
    const isShorthand = ts.isShorthandPropertyAssignment(name.parent) && name.parent.name === name;
    const meant = isShorthand ? yield* app.checker.getShorthandAssignmentValueSymbol.gen(name.parent) : symbols[index];
    if (!meant) return undefined;
    const isAlias = (meant.flags & SymbolFlags.Alias) !== 0;
    return isAlias ? (yield* app.checker.getAliasedSymbol.gen(meant)).id : meant.id;
  }
  return app.ask(names.map(originOf));
}

/** The exports of one app that nothing uses, or nothing but its tests. */
export function unusedExports(
  app: AppProgram,
  root: string,
  sourceFiles: readonly string[],
  files: readonly string[],
  borders: AppBorders,
): CheckDiagnostic[] {
  const all = sourceFiles.flatMap((path): ProjectFile[] => {
    const source = app.sources.get(path);
    return source ? [{ path, source }] : [];
  });
  const judged = judgedFiles(app, root, all, files);
  const exported = judged.flatMap((file) =>
    file.source.statements
      .flatMap(exportedNames)
      .filter((name) => !borders.isUsedElsewhere(file.path, name.getText(file.source)))
      .map((name): ExportedName => ({ file, name })),
  );
  if (exported.length === 0) return [];
  const symbols = app.symbolsAt(exported.map((entry) => entry.name));
  const unused = new Map<number, ExportedName>();
  for (const [index, entry] of exported.entries()) {
    const symbol = symbols[index];
    if (symbol) unused.set(symbol.id, entry);
  }
  const declaredNames = new Set(exported.map((entry) => entry.name));
  // Only these words can stand for one of them: to use an export under another
  // name, a file first has to import it under its own.
  const judgedSources = new Set(judged.map((file) => file.source));
  const words = withNewNames(all, new Set(exported.map((entry) => entry.name.getText(entry.file.source))));
  const usesIn = (list: readonly ProjectFile[]): Set<number | undefined> => {
    const uses: Node[] = [];
    const visit = (node: Node): void => {
      const isUse = ts.isIdentifier(node) && words.has(node.text) && !declaredNames.has(node) && !isMemberName(node);
      if (isUse && !isPassedOn(node, judgedSources, borders, root)) uses.push(node);
      node.forEachChild(visit);
    };
    for (const file of list) visit(file.source);
    return new Set(originsOf(app, uses));
  };
  const shippedUses = usesIn(all.filter((file) => !TEST_PATH.test(file.path)));
  const testUses = usesIn(all.filter((file) => TEST_PATH.test(file.path)));
  return [...unused]
    .filter(([symbol]) => !shippedUses.has(symbol))
    .map(([symbol, { file, name }]) => {
      const rule = testUses.has(symbol) ? PROJECT_RULES.testOnlyExport : PROJECT_RULES.unusedExport;
      return findingAt(rule, file, name, name.getText(file.source));
    });
}

/**
 * `export { load } from "#src/load.ts"` uses nothing: it hands the name on, and
 * whoever takes it there uses it. Only a file whose takers are all known by name
 * can say that; one that is loaded whole, or by others, hands out to people nobody sees.
 */
function isPassedOn(node: Node, judged: ReadonlySet<SourceFile>, borders: AppBorders, root: string): boolean {
  if (!ts.isExportSpecifier(node.parent)) return false;
  const source = node.getSourceFile();
  const isFromElsewhere = ts.findAncestor(node, ts.isExportDeclaration)?.moduleSpecifier !== undefined;
  const path = relative(root, source.fileName).split(sep).join("/");
  return isFromElsewhere && judged.has(source) && !borders.isUsedElsewhere(path, node.parent.name.text);
}

function packagesIn(
  root: string,
  files: readonly string[],
): readonly { readonly directory: string; readonly text: string }[] {
  return files
    .filter((file) => posix.basename(file) === "package.json")
    .map((file) => ({ directory: posix.dirname(file), text: readFileSync(join(root, file), "utf8") }));
}

/** `export { load as read } from`: from there on the export goes by its new name as well. */
function withNewNames(files: readonly ProjectFile[], names: ReadonlySet<string>): Set<string> {
  const words = new Set(names);
  const renamed: [string, string][] = [];
  for (const { source } of files) {
    for (const statement of source.statements) {
      const clause = ts.isExportDeclaration(statement) ? statement.exportClause : undefined;
      if (!clause || !ts.isNamedExports(clause)) continue;
      for (const { propertyName, name } of clause.elements) {
        if (propertyName) renamed.push([propertyName.text, name.text]);
      }
    }
  }
  for (let count = -1; count !== words.size; ) {
    count = words.size;
    for (const [oldName, newName] of renamed) if (words.has(oldName)) words.add(newName);
  }
  return words;
}

interface ExportedName {
  readonly file: ProjectFile;
  readonly name: Node;
}

/** `order.total`: the name of a field, which no import can stand for. A file taken whole is not judged at all. */
function isMemberName(node: Node): boolean {
  return ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
}

/** Copies are looked for in all apps at once: a function copied into another app is a copy too. */
export function copiesIn(sources: ReadonlyMap<string, SourceFile>): CheckDiagnostic[] {
  const shipped = [...sources].filter(([path]) => !TEST_PATH.test(path));
  return copiedFunctions(shipped.map(([path, source]) => ({ path, source })));
}
