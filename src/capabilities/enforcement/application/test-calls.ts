import type { Node } from "typescript/ast";
import * as ts from "typescript/ast";

const TEST_SOURCES: ReadonlySet<string> = new Set(["bun:test", "node:test", "vitest", "@jest/globals"]);
export const TEST_NAMES: ReadonlySet<string> = new Set(["test", "it", "describe", "suite"]);
export interface FileNames {
  /** Names that stand for a test function: imported ones, under any alias, and the globals. */
  readonly testNames: Set<string>;
  /** `import * as bun from "bun:test"`: names whose members are test functions. */
  readonly moduleNames: Set<string>;
  /** Names the file declares itself, which hide a global of the same name. */
  readonly localNames: Set<string>;
}

/** Whether a name comes from a package of tests. */
function isTestSource(importedName: Node): boolean {
  const path = ts.findAncestor(importedName, ts.isImportDeclaration)?.moduleSpecifier;
  return path !== undefined && ts.isStringLiteral(path) && TEST_SOURCES.has(path.text);
}

/** Which names of the file stand for test functions. */
export function readNames(sourceFile: ts.SourceFile): FileNames {
  const names: FileNames = { testNames: new Set(), moduleNames: new Set(), localNames: new Set() };
  const visit = (node: Node): void => {
    if (ts.isImportSpecifier(node)) {
      const hasTestName = TEST_NAMES.has((node.propertyName ?? node.name).text);
      const isTestName = hasTestName && isTestSource(node);
      (isTestName ? names.testNames : names.localNames).add(node.name.text);
    } else if (ts.isNamespaceImport(node)) {
      (isTestSource(node) ? names.moduleNames : names.localNames).add(node.name.text);
    } else if (
      (ts.isVariableDeclaration(node) || ts.isParameterDeclaration(node) || ts.isFunctionDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      names.localNames.add(node.name.text);
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  for (const name of TEST_NAMES) if (!names.localNames.has(name)) names.testNames.add(name);
  return names;
}

/** `test`, `bun.test`, `test.concurrent`, `test.each(rows)`: whether the expression starts at a test function. */
export function startsAtTest(node: Node, names: FileNames): boolean {
  if (ts.isIdentifier(node)) return names.testNames.has(node.text);
  if (ts.isPropertyAccessExpression(node)) {
    const isModuleName = ts.isIdentifier(node.expression) && names.moduleNames.has(node.expression.text);
    return isModuleName ? TEST_NAMES.has(node.name.text) : startsAtTest(node.expression, names);
  }
  return ts.isCallExpression(node) && startsAtTest(node.expression, names);
}

const GROUP_NAMES: ReadonlySet<string> = new Set(["describe", "suite"]);

/** `describe.each(rows)` and the like: a group of tests is no test itself. */
function isGroup(node: Node): boolean {
  if (ts.isIdentifier(node)) return GROUP_NAMES.has(node.text);
  if (ts.isPropertyAccessExpression(node)) return GROUP_NAMES.has(node.name.text) || isGroup(node.expression);
  return ts.isCallExpression(node) && isGroup(node.expression);
}

/** Every call that defines a test, `test("adds", ...)` or `test.each(rows)("adds", ...)`, with what it runs. */
export function listTestCalls(sourceFile: ts.SourceFile): ts.CallExpression[] {
  const names = readNames(sourceFile);
  const testCalls: ts.CallExpression[] = [];
  const visit = (node: Node): void => {
    if (ts.isCallExpression(node) && startsAtTest(node.expression, names) && !isGroup(node.expression)) {
      const hasBody = node.arguments.some((argument) => !ts.isStringLiteralLikeNode(argument));
      if (hasBody && node.arguments.length > 1) testCalls.push(node);
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return testCalls;
}
