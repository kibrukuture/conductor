import { readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import type { Node, Program, SourceFile, Statement, Symbol, TypeChecker } from "typescript-compiler";
import * as ts from "typescript-compiler";
import type { AppBorders } from "#src/capabilities/enforcement/application/app-borders.ts";
import { isLoadedByOthers } from "#src/capabilities/enforcement/application/entry-point.ts";
import { importedPath, TEST_PATH } from "#src/capabilities/enforcement/application/trap-rules.ts";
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
    ts.isAccessor(node);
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
      ts.forEachChild(node, visit);
    };
    visit(file.source);
  }
  return findings;
}

/** What a name stands for, followed through imports and re-exports to where it is written. */
function originOf(checker: TypeChecker, symbol: Symbol): Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

/** The names a statement exports where it declares them. A default export belongs to whoever loads the file. */
function exportedNames(statement: Statement): Node[] {
  const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : [];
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
  program: Program,
  root: string,
  all: readonly ProjectFile[],
  files: readonly string[],
): ProjectFile[] {
  const imported = new Set<string>();
  const taken = new Set<string>();
  for (const file of all) {
    const visit = (node: Node): void => {
      const pathNode = importedPath(node);
      if (pathNode && ts.isStringLiteralLike(pathNode)) {
        const resolved = ts.resolveModuleName(
          pathNode.text,
          file.source.fileName,
          program.getCompilerOptions(),
          ts.sys,
        );
        const target = relative(root, resolved.resolvedModule?.resolvedFileName ?? root)
          .split(sep)
          .join("/");
        if (isWholeFile(node)) taken.add(target);
        if (!TEST_PATH.test(file.path)) imported.add(target);
      }
      ts.forEachChild(node, visit);
    };
    visit(file.source);
  }
  const packages = packagesIn(root, files);
  return all.filter(
    ({ path }) =>
      imported.has(path) &&
      !taken.has(path) &&
      !TEST_PATH.test(path) &&
      !packages.some((entry) => isLoadedByOthers(entry.text, entry.directory, path)),
  );
}

function idleExports(
  program: Program,
  root: string,
  all: readonly ProjectFile[],
  files: readonly string[],
  borders: AppBorders,
): CheckDiagnostic[] {
  const checker = program.getTypeChecker();
  const unused = new Map<Symbol, ExportedName>();
  const judged = judgedFiles(program, root, all, files);
  for (const file of judged) {
    for (const name of file.source.statements.flatMap(exportedNames)) {
      const symbol = checker.getSymbolAtLocation(name);
      const isKept = borders.isUsedElsewhere(file.path, name.getText(file.source));
      if (symbol && !isKept) unused.set(symbol, { file, name });
    }
  }
  if (unused.size === 0) return [];
  const testOnly = new Map<Symbol, ExportedName>();
  const declaredNames = new Set([...unused.values()].map((entry) => entry.name));
  // Asking what a name stands for is slow, and only these words can stand for one of them:
  // to use an export under another name, a file first has to import it under its own.
  const judgedSources = new Set(judged.map((file) => file.source));
  const words = withNewNames(all, new Set([...unused.values()].map((entry) => entry.name.getText(entry.file.source))));
  const usedSymbol = (node: Node): Symbol | undefined => {
    if (!ts.isIdentifier(node) || !words.has(node.text) || declaredNames.has(node) || isMemberName(node)) return;
    if (isPassedOn(node, judgedSources, borders, root)) return;
    const isShorthand = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node;
    const symbol = isShorthand
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    return symbol && originOf(checker, symbol);
  };
  const visitAll = (list: readonly ProjectFile[], see: (symbol: Symbol) => void): void => {
    const visit = (node: Node): void => {
      const symbol = usedSymbol(node);
      if (symbol) see(symbol);
      ts.forEachChild(node, visit);
    };
    for (const file of list) visit(file.source);
  };
  visitAll(
    all.filter((file) => !TEST_PATH.test(file.path)),
    (symbol) => unused.delete(symbol),
  );
  visitAll(
    all.filter((file) => TEST_PATH.test(file.path)),
    (symbol) => {
      const entry = unused.get(symbol);
      if (entry) testOnly.set(symbol, entry);
    },
  );
  return [...unused].map(([symbol, { file, name }]) => {
    const rule = testOnly.has(symbol) ? PROJECT_RULES.testOnlyExport : PROJECT_RULES.unusedExport;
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
  const isFromElsewhere = node.parent.parent.parent.moduleSpecifier !== undefined;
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

/** The files of an app as its program read them. */
function projectFiles(program: Program, root: string, sourceFiles: readonly string[]): ProjectFile[] {
  return sourceFiles.flatMap((path): ProjectFile[] => {
    const source = program.getSourceFile(join(root, path));
    return source ? [{ path, source }] : [];
  });
}

/** The exports of one app that nothing uses, or nothing but its tests. */
export function unusedExports(
  program: Program,
  root: string,
  sourceFiles: readonly string[],
  files: readonly string[],
  borders: AppBorders,
): CheckDiagnostic[] {
  return idleExports(program, root, projectFiles(program, root, sourceFiles), files, borders);
}

/** Copies are looked for in all apps at once: a function copied into another app is a copy too. */
export function copiesIn(sources: ReadonlyMap<string, SourceFile>): CheckDiagnostic[] {
  const shipped = [...sources].filter(([path]) => !TEST_PATH.test(path));
  return copiedFunctions(shipped.map(([path, source]) => ({ path, source })));
}
