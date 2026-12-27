import { join } from "node:path";
import type { Expression, Node, Program, Symbol, TypeChecker } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { isEmptyTest } from "#src/capabilities/enforcement/application/off-switches.ts";
import { listTestCalls } from "#src/capabilities/enforcement/application/test-calls.ts";
import { TEST_PATH } from "#src/capabilities/enforcement/application/trap-rules.ts";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

/**
 * A test that calls the code and compares nothing passes as long as nothing
 * throws. The comparison may stand in a helper, so calls are followed into the
 * project's own test code, and never into the code under test.
 */
const COMPARING_NAMES = /^(?:assert|expectTypeOf|assertType)/;
const FOLLOW_DEPTH = 6;

/** `expect(sum).toBe(2)`, `await expect(run()).rejects.toThrow()`: an `expect` that something is asked of. */
function isExpectation(node: Node): boolean {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  const startOf = (expression: Expression): Expression =>
    ts.isPropertyAccessExpression(expression) ? startOf(expression.expression) : expression;
  const start = startOf(node.expression);
  const called = ts.isCallExpression(start) ? start.expression : start;
  return ts.isIdentifier(called) && called.text === "expect";
}

/** `assert(ok)`, `assert.equal(a, b)`, `fc.assert(...)`. */
function isAssertion(node: Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  const called = node.expression;
  if (ts.isIdentifier(called)) return COMPARING_NAMES.test(called.text);
  if (!ts.isPropertyAccessExpression(called)) return false;
  return (
    COMPARING_NAMES.test(called.name.text) ||
    (ts.isIdentifier(called.expression) && COMPARING_NAMES.test(called.expression.text))
  );
}

function originOf(checker: TypeChecker, symbol: Symbol): Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

/** Whether a name, called or handed on, stands for a helper of the tests that compares. */
function isComparingHelper(checker: TypeChecker, node: Node, depth: number, seen: Set<Node>): boolean {
  if (!ts.isIdentifier(node) || depth === 0) return false;
  const symbol = checker.getSymbolAtLocation(node);
  const declarations = symbol ? (originOf(checker, symbol).declarations ?? []) : [];
  return declarations.some((declaration) => {
    const isTestCode = TEST_PATH.test(declaration.getSourceFile().fileName);
    if (!isTestCode || seen.has(declaration)) return false;
    seen.add(declaration);
    return hasComparison(checker, declaration, depth - 1, seen);
  });
}

function hasComparison(checker: TypeChecker, node: Node, depth: number, seen: Set<Node>): boolean {
  if (isExpectation(node) || isAssertion(node) || ts.isThrowStatement(node)) return true;
  if (isComparingHelper(checker, node, depth, seen)) return true;
  return ts.forEachChild(node, (child) => hasComparison(checker, child, depth, seen)) === true;
}

/** `test.connect(...)` where `test` is a variable of the file and no test function. */
function isOwnName(checker: TypeChecker, testCall: ts.CallExpression): boolean {
  let called: Expression = testCall.expression;
  while (ts.isPropertyAccessExpression(called) || ts.isCallExpression(called)) called = called.expression;
  const declaration = checker.getSymbolAtLocation(called)?.declarations?.[0];
  return (
    declaration !== undefined &&
    (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration)) &&
    declaration.getSourceFile() === testCall.getSourceFile() &&
    !isTestAlias(declaration)
  );
}

/** `const bench = (name, run) => test(name, run)`: what it runs is written where `bench` is called. */
function isWrapper(checker: TypeChecker, testCall: ts.CallExpression): boolean {
  const body = testCall.arguments.at(-1);
  if (!body || !ts.isIdentifier(body)) return false;
  const declaration = checker.getSymbolAtLocation(body)?.valueDeclaration;
  return declaration !== undefined && ts.isParameter(declaration);
}

/** `const check = test` or `const each = test.each(rows)`: still a test function. */
function isTestAlias(declaration: ts.VariableDeclaration | ts.ParameterDeclaration): boolean {
  const text = declaration.initializer?.getText() ?? "";
  return /^(?:test|it)\b/.test(text);
}

/** Every test that compares nothing. One that does not even call anything is reported by its own rule. */
export function testsWithoutComparison(
  program: Program,
  root: string,
  sourceFiles: readonly string[],
): CheckDiagnostic[] {
  const checker = program.getTypeChecker();
  return sourceFiles
    .filter((file) => TEST_PATH.test(file))
    .flatMap((file) => {
      const source = program.getSourceFile(join(root, file));
      if (!source) return [];
      return listTestCalls(source)
        .filter((testCall) => !isOwnName(checker, testCall))
        .filter((testCall) => !isEmptyTest(testCall) && !isWrapper(checker, testCall))
        .filter((testCall) => !testCall.arguments.some((part) => hasComparison(checker, part, FOLLOW_DEPTH, new Set())))
        .map((testCall): CheckDiagnostic => {
          const position = source.getLineAndCharacterOfPosition(testCall.getStart(source));
          const { id, message, fixRecipe } = CHECK_RULES.testWithoutComparison;
          return { ruleId: id, file, line: position.line + 1, column: position.character + 1, message, fixRecipe };
        });
    });
}
