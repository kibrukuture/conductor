import type { Expression, Identifier, Node } from "typescript/ast";
import * as ts from "typescript/ast";
import { SymbolFlags } from "typescript/sync";
import type { AppProgram } from "#src/capabilities/enforcement/application/compiler.ts";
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

/** Looks up what the names in a test stand for, and remembers it: tests share their helpers. */
class HelperSearch {
  private readonly app: AppProgram;
  private readonly answers = new Map<number, boolean>();

  constructor(app: AppProgram) {
    this.app = app;
  }

  /** Whether the code compares something, itself or in a helper of the tests it calls or hands on. */
  hasComparison(node: Node, depth = FOLLOW_DEPTH): boolean {
    if (hasOwnComparison(node)) return true;
    return depth > 0 && namesIn(node).some((name) => this.isComparingHelper(name, depth));
  }

  /** `test.connect(...)` where `test` is a variable of the file and no test function. */
  isOwnName(testCall: ts.CallExpression): boolean {
    let called: Expression = testCall.expression;
    while (ts.isPropertyAccessExpression(called) || ts.isCallExpression(called)) called = called.expression;
    const [declaration] = this.app.checker.getSymbolAtLocation(called)?.declarations ?? [];
    if (declaration?.kind !== ts.SyntaxKind.VariableDeclaration && declaration?.kind !== ts.SyntaxKind.Parameter) {
      return false;
    }
    const node = declaration.resolve();
    const isVariable = node && (ts.isVariableDeclaration(node) || ts.isParameterDeclaration(node));
    return isVariable === true && node.getSourceFile() === testCall.getSourceFile() && !isTestAlias(node);
  }

  /** `const bench = (name, run) => test(name, run)`: what it runs is written where `bench` is called. */
  isWrapper(testCall: ts.CallExpression): boolean {
    const body = testCall.arguments.at(-1);
    if (!body || !ts.isIdentifier(body)) return false;
    return this.app.checker.getSymbolAtLocation(body)?.valueDeclaration?.kind === ts.SyntaxKind.Parameter;
  }

  private isComparingHelper(name: Identifier, depth: number): boolean {
    const { checker } = this.app;
    const symbol = checker.getSymbolAtLocation(name);
    if (!symbol) return false;
    const origin = (symbol.flags & SymbolFlags.Alias) === 0 ? symbol : checker.getAliasedSymbol(symbol);
    const known = this.answers.get(origin.id);
    if (known !== undefined) return known;
    // While it is being looked at, a helper that leads back to itself adds nothing.
    this.answers.set(origin.id, false);
    const isComparing = origin.declarations.some((declaration) => {
      const node = declaration.resolve();
      const file = node && this.app.pathOf(node.getSourceFile().fileName);
      return node && file && TEST_PATH.test(file) ? this.hasComparison(node, depth - 1) : false;
    });
    this.answers.set(origin.id, isComparing);
    return isComparing;
  }
}

function hasOwnComparison(node: Node): boolean {
  if (isExpectation(node) || isAssertion(node) || ts.isThrowStatement(node)) return true;
  return node.forEachChild(hasOwnComparison) === true;
}

/** The names in some code, each once; the name of a member stands for nothing on its own. */
function namesIn(node: Node): Identifier[] {
  const names = new Map<string, Identifier>();
  const visit = (child: Node): void => {
    if (ts.isIdentifier(child) && !names.has(child.text)) names.set(child.text, child);
    child.forEachChild(visit);
  };
  visit(node);
  return [...names.values()];
}

/** `const check = test` or `const each = test.each(rows)`: still a test function. */
function isTestAlias(declaration: ts.VariableDeclaration | ts.ParameterDeclaration): boolean {
  const text = declaration.initializer?.getText() ?? "";
  return /^(?:test|it)\b/.test(text);
}

/** Every test that compares nothing. One that does not even call anything is reported by its own rule. */
export function testsWithoutComparison(app: AppProgram, files: readonly string[]): CheckDiagnostic[] {
  const search = new HelperSearch(app);
  return files
    .filter((file) => TEST_PATH.test(file))
    .flatMap((file) => {
      const source = app.sources.get(file);
      if (!source) return [];
      return listTestCalls(source)
        .filter((testCall) => !isEmptyTest(testCall) && !testCall.arguments.some(hasOwnComparison))
        .filter((testCall) => !search.isOwnName(testCall) && !search.isWrapper(testCall))
        .filter((testCall) => !testCall.arguments.some((part) => search.hasComparison(part)))
        .map((testCall): CheckDiagnostic => {
          const position = source.getLineAndCharacterOfPosition(testCall.getStart(source));
          const { id, message, fixRecipe } = CHECK_RULES.testWithoutComparison;
          return { ruleId: id, file, line: position.line + 1, column: position.character + 1, message, fixRecipe };
        });
    });
}
