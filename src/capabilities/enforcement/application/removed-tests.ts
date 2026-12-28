import { posix } from "node:path";
import type { Node } from "typescript/ast";
import * as ts from "typescript/ast";
import type { Compiler } from "#src/capabilities/enforcement/application/compiler.ts";
import { listTestCalls } from "#src/capabilities/enforcement/application/test-calls.ts";
import { GIT } from "#src/shared/git.ts";

export interface RemovedTests {
  readonly path: string;
  readonly titles: readonly string[];
}

export interface TestComparison {
  readonly cwd: string;
  /** The commit the work started from, and the one it ended at. */
  readonly base: string;
  readonly head: string;
}

const TEST_FILE = /[._](?:test|spec)\.tsx?$/;

function gitText(cwd: string, args: readonly string[]): string | null {
  const run = Bun.spawnSync([...GIT, "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore" });
  return run.exitCode === 0 ? run.stdout.toString() : null;
}

function titleOf(testCall: ts.CallExpression): string {
  const title = testCall.arguments[0];
  if (!title) return "";
  return ts.isStringLiteralLikeNode(title) ? title.text : title.getText();
}

function titlesAt(compiler: Compiler, request: TestComparison, commit: string, path: string): string[] {
  const text = gitText(request.cwd, ["show", `${commit}:${path}`]);
  return text === null ? [] : listTestCalls(compiler.parse(path, text)).map(titleOf);
}

/** What is asked about both commits again and again, read once. */
interface BothSides {
  readonly filesBefore: ReadonlySet<string>;
  readonly filesAfter: ReadonlySet<string>;
  /** Every name that some file still exports after the change. */
  readonly exportedAfter: ReadonlySet<string>;
  /** The titles of all tests after the change: one that moved to another file is not gone. */
  readonly titlesAfter: ReadonlySet<string>;
}

function filesAt({ cwd }: TestComparison, commit: string): ReadonlySet<string> {
  return new Set((gitText(cwd, ["ls-tree", "-r", "--name-only", "-z", commit]) ?? "").split("\0"));
}

function readBothSides(compiler: Compiler, request: TestComparison): BothSides {
  const lines = gitText(request.cwd, ["grep", "-hF", "export ", request.head, "--", "*.ts", "*.tsx"]) ?? "";
  const names = lines
    .split("\n")
    .flatMap((line) => line.slice(line.indexOf("export ") + 7).match(/[A-Za-z0-9_$]+/g) ?? []);
  const filesAfter = filesAt(request, request.head);
  const titles = [...filesAfter]
    .filter((path) => TEST_FILE.test(path))
    .flatMap((path) => titlesAt(compiler, request, request.head, path));
  return {
    filesBefore: filesAt(request, request.base),
    filesAfter,
    titlesAfter: new Set(titles),
    exportedAfter: new Set(names),
  };
}

/**
 * The names and file paths in a test file that stand for something the project
 * no longer has. A helper of the test file that uses one counts as gone too.
 */
function goneNames(sides: BothSides, sourceFile: ts.SourceFile): ReadonlySet<string> {
  const gone = new Set<string>();
  const visit = (node: Node): void => {
    if (ts.isImportSpecifier(node)) {
      const from = ts.findAncestor(node, ts.isImportDeclaration)?.moduleSpecifier;
      const isOwn = from !== undefined && ts.isStringLiteral(from) && /^[#.]/.test(from.text);
      if (isOwn && !sides.exportedAfter.has((node.propertyName ?? node.name).text)) gone.add(node.name.text);
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const { text } = node.moduleSpecifier;
      const path = text.startsWith("#") ? text.slice(1) : posix.join(posix.dirname(sourceFile.fileName.slice(1)), text);
      const namedParts = [node.importClause?.name, node.importClause?.namedBindings];
      if (sides.filesBefore.has(path) && !sides.filesAfter.has(path)) {
        for (const part of namedParts) {
          if (part && ts.isIdentifier(part)) gone.add(part.text);
          if (part && ts.isNamespaceImport(part)) gone.add(part.name.text);
        }
      }
    } else if (ts.isStringLiteralLikeNode(node) && !ts.isImportDeclaration(node.parent)) {
      const path = node.text.replace(/^\.\//, "");
      if (sides.filesBefore.has(path) && !sides.filesAfter.has(path)) gone.add(node.text);
    }
    node.forEachChild(visit);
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
  if ((ts.isIdentifier(node) || ts.isStringLiteralLikeNode(node)) && names.has(node.text)) return true;
  return node.forEachChild((child) => usesAny(child, names)) === true;
}

/** The tests of one file that are gone although what they tested is still there. */
function removedFrom(compiler: Compiler, request: TestComparison, path: string, sides: BothSides): string[] {
  const text = gitText(request.cwd, ["show", `${request.base}:${path}`]);
  if (text === null) return [];
  const sourceFile = compiler.parse(path, text);
  const testCalls = listTestCalls(sourceFile);
  const titlesBefore = new Set(testCalls.map(titleOf));
  const titlesAfter = titlesAt(compiler, request, request.head, path);
  const missing = testCalls.filter((testCall) => {
    const title = titleOf(testCall);
    return !titlesAfter.includes(title) && !sides.titlesAfter.has(title);
  });
  if (missing.length === 0) return [];
  const gone = goneNames(sides, sourceFile);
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
export function findRemovedTests(compiler: Compiler, request: TestComparison): RemovedTests[] {
  const { cwd, base, head } = request;
  const changed = gitText(cwd, ["diff", "--no-renames", "--diff-filter=MD", "--name-only", "-z", `${base}..${head}`]);
  const testFiles = (changed ?? "").split("\0").filter((path) => TEST_FILE.test(path));
  if (testFiles.length === 0) return [];
  const sides = readBothSides(compiler, request);
  return testFiles.flatMap((path) => {
    const removed = removedFrom(compiler, request, path, sides);
    return removed.length === 0 ? [] : [{ path, titles: removed }];
  });
}
