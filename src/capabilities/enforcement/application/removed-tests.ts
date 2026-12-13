import { posix } from "node:path";
import type { Node } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { listTestCalls } from "#src/capabilities/enforcement/application/test-calls.ts";
import { GIT } from "#src/shared/git.ts";

export interface RemovedTests {
  readonly path: string;
  readonly reason: string;
}

export interface TestComparison {
  readonly cwd: string;
  /** The commit the work started from, and the one it ended at. */
  readonly base: string;
  readonly head: string;
  /** The commit the whole plan started from: a test the plan wrote itself, it may remove again. */
  readonly planBase: string | null;
}

const TEST_FILE = /[._](?:test|spec)\.tsx?$/;

function gitText(cwd: string, args: readonly string[]): string | null {
  const run = Bun.spawnSync([...GIT, "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore" });
  return run.exitCode === 0 ? run.stdout.toString() : null;
}

function parse(path: string, text: string): ts.SourceFile {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
}

function titleOf(testCall: ts.CallExpression): string {
  const title = testCall.arguments[0];
  if (!title) return "";
  return ts.isStringLiteralLike(title) ? title.text : title.getText();
}

function titlesAt(request: TestComparison, commit: string, path: string): string[] {
  const text = gitText(request.cwd, ["show", `${commit}:${path}`]);
  return text === null ? [] : listTestCalls(parse(path, text)).map(titleOf);
}

/** Whether the project still exports this name, from any file. */
function isExported(request: TestComparison, name: string): boolean {
  const word = `(^|[^A-Za-z0-9_$])${name.replaceAll("$", "\\$")}([^A-Za-z0-9_$]|$)`;
  const pattern = `export .*${word}`;
  return gitText(request.cwd, ["grep", "-lE", pattern, request.head, "--", "*.ts", "*.tsx"]) !== null;
}

/**
 * The names and file paths in a test file that stand for something the project
 * no longer has. A helper of the test file that uses one counts as gone too.
 */
function goneNames(request: TestComparison, sourceFile: ts.SourceFile): ReadonlySet<string> {
  const gone = new Set<string>();
  const oldFiles = new Set(
    (gitText(request.cwd, ["ls-tree", "-r", "--name-only", "-z", request.base]) ?? "").split("\0"),
  );
  const newFiles = new Set(
    (gitText(request.cwd, ["ls-tree", "-r", "--name-only", "-z", request.head]) ?? "").split("\0"),
  );
  const visit = (node: Node): void => {
    if (ts.isImportSpecifier(node)) {
      const from = node.parent.parent.parent.moduleSpecifier;
      const isOwn = ts.isStringLiteral(from) && /^[#.]/.test(from.text);
      if (isOwn && !isExported(request, (node.propertyName ?? node.name).text)) gone.add(node.name.text);
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const { text } = node.moduleSpecifier;
      const path = text.startsWith("#") ? text.slice(1) : posix.join(posix.dirname(sourceFile.fileName), text);
      const namedParts = [node.importClause?.name, node.importClause?.namedBindings];
      if (oldFiles.has(path) && !newFiles.has(path)) {
        for (const part of namedParts) {
          if (part && ts.isIdentifier(part)) gone.add(part.text);
          if (part && ts.isNamespaceImport(part)) gone.add(part.name.text);
        }
      }
    } else if (ts.isStringLiteralLike(node) && !ts.isImportDeclaration(node.parent)) {
      const path = node.text.replace(/^\.\//, "");
      if (oldFiles.has(path) && !newFiles.has(path)) gone.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  let previousSize = -1;
  while (gone.size !== previousSize) {
    previousSize = gone.size;
    for (const statement of sourceFile.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name && usesAny(statement, gone)) {
        gone.add(statement.name.text);
      } else if (ts.isVariableStatement(statement) && usesAny(statement, gone)) {
        for (const { name } of statement.declarationList.declarations) gone.add(name.getText());
      }
    }
  }
  return gone;
}

function usesAny(node: Node, names: ReadonlySet<string>): boolean {
  if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && names.has(node.text)) return true;
  return ts.forEachChild(node, (child) => usesAny(child, names)) === true;
}

/** The tests of one file that are gone although what they tested is still there. */
function removedFrom(request: TestComparison, path: string, everyTitle: () => ReadonlySet<string>): string[] {
  const text = gitText(request.cwd, ["show", `${request.base}:${path}`]);
  if (text === null) return [];
  const sourceFile = parse(path, text);
  const testCalls = listTestCalls(sourceFile);
  const titlesBefore = new Set(testCalls.map(titleOf));
  const titlesAfter = titlesAt(request, request.head, path);
  const planTitles = request.planBase === null ? null : new Set(titlesAt(request, request.planBase, path));
  const missing = testCalls.filter((testCall) => {
    const title = titleOf(testCall);
    return !titlesAfter.includes(title) && planTitles?.has(title) !== false && !everyTitle().has(title);
  });
  if (missing.length === 0) return [];
  const gone = goneNames(request, sourceFile);
  const removed = missing.filter((testCall) => !usesAny(testCall, gone)).map(titleOf);
  // A test that was given another name, or written anew, stands in for an old one.
  const addedCount = titlesAfter.filter((title) => !titlesBefore.has(title)).length;
  return removed.slice(addedCount);
}

/**
 * Tests that existed before the work and are gone after it. Deleting the test is
 * the shortest way past a failure, so a test may only go together with what it
 * tests. Empty when every change is fine.
 */
export function findRemovedTests(request: TestComparison): RemovedTests[] {
  const { cwd, base, head } = request;
  const changed = gitText(cwd, ["diff", "--no-renames", "--diff-filter=MD", "--name-only", "-z", `${base}..${head}`]);
  const testFiles = (changed ?? "").split("\0").filter((path) => TEST_FILE.test(path));
  let titles: ReadonlySet<string> | null = null;
  const everyTitle = (): ReadonlySet<string> => {
    const files = (gitText(cwd, ["ls-tree", "-r", "--name-only", "-z", head]) ?? "").split("\0");
    titles ??= new Set(files.filter((path) => TEST_FILE.test(path)).flatMap((path) => titlesAt(request, head, path)));
    return titles;
  };
  return testFiles.flatMap((path) => {
    const removed = removedFrom(request, path, everyTitle);
    if (removed.length === 0) return [];
    const list = removed.map((title) => `"${title}"`).join(", ");
    const reason = `the test ${list} is gone, but what it tests is still there; put it back and make it pass. If the project should behave differently now, change what the test expects`;
    return [{ path, reason }];
  });
}
