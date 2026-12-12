import { join } from "node:path";
import type { Expression, Node, Program, SourceFile, Type, TypeChecker } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

/**
 * `any` that nobody wrote: `JSON.parse`, `response.json()`, an untyped package.
 * The compiler lets such a value pass as every type. Here it may only go where
 * `unknown` is expected, so it has to be decoded before anything reads it.
 */
const K = ts.SyntaxKind;

/** An import of a package without types is allowed: it reads as `any`, and the any-leak rule makes every use check it. */
export const UNTYPED_IMPORT_CODE = 7016;

const COMPARISONS: ReadonlySet<ts.SyntaxKind> = new Set([
  K.EqualsEqualsEqualsToken,
  K.ExclamationEqualsEqualsToken,
  K.InstanceOfKeyword,
]);

const FALLBACKS: ReadonlySet<ts.SyntaxKind> = new Set([
  K.QuestionQuestionToken,
  K.BarBarToken,
  K.AmpersandAmpersandToken,
]);

function isAny(type: Type): boolean {
  return (type.flags & ts.TypeFlags.Any) !== 0;
}

/** An identifier that only names something: a declaration, a member, a property key. */
function isNameOnly(expression: Expression): boolean {
  const parent = expression.parent;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === expression;
  if (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) return parent.name === expression;
  if (ts.isVariableDeclaration(parent) || ts.isParameter(parent)) return parent.name === expression;
  if (ts.isBindingElement(parent)) return parent.initializer !== expression;
  return !ts.isExpression(parent) && !ts.isStatement(parent) && !isCarrierNode(parent);
}

/** Parents that are neither an expression nor a statement but still hold a value. */
function isCarrierNode(parentNode: Node): boolean {
  return (
    ts.isShorthandPropertyAssignment(parentNode) ||
    ts.isSpreadAssignment(parentNode) ||
    ts.isTemplateSpan(parentNode) ||
    ts.isComputedPropertyName(parentNode) ||
    ts.isCaseClause(parentNode) ||
    ts.isJsxExpression(parentNode) ||
    ts.isJsxSpreadAttribute(parentNode)
  );
}

/** The value passes through its parent unchanged, so the parent is judged instead. */
function isPassedOn(expression: Expression): boolean {
  const parent = expression.parent;
  if (ts.isParenthesizedExpression(parent) || ts.isAwaitExpression(parent)) return true;
  if (ts.isConditionalExpression(parent)) return parent.condition !== expression;
  return ts.isBinaryExpression(parent) && FALLBACKS.has(parent.operatorToken.kind) && parent.right === expression;
}

/** Uses that read nothing from the value, and the path inside `import("...")`. */
function isHarmless(expression: Expression): boolean {
  const parent = expression.parent;
  if (ts.isCallExpression(parent) && parent.expression.kind === K.ImportKeyword) return true;
  if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent) || ts.isTypeOfExpression(parent)) return true;
  if (!ts.isBinaryExpression(parent)) return false;
  if (COMPARISONS.has(parent.operatorToken.kind)) return true;
  return parent.operatorToken.kind === K.EqualsToken && parent.left === expression;
}

/** Whether a value of this type smuggles `any` into what its place expects. */
function isLeak(typeCheck: TypeChecker, type: Type, expected: Type): boolean {
  // `unknown` forces a decode, and a place typed `any` or `T` reads nothing: what
  // comes out of it is `any` again and is judged where it is used.
  if ((expected.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any | ts.TypeFlags.TypeParameter)) !== 0) return false;
  if (isAny(type)) return true;
  const entryType = typeCheck.getIndexTypeOfType(type, ts.IndexKind.Number);
  const expectedEntry = typeCheck.getIndexTypeOfType(expected, ts.IndexKind.Number);
  if (entryType && expectedEntry && isAny(entryType)) return isLeak(typeCheck, entryType, expectedEntry);
  if (type.getSymbol()?.name !== "Promise") return false;
  const settled = typeCheck.getAwaitedType(type);
  const expectedSettled = typeCheck.getAwaitedType(expected);
  return settled !== undefined && expectedSettled !== undefined && isAny(settled)
    ? isLeak(typeCheck, settled, expectedSettled)
    : false;
}

function isLeaking(typeCheck: TypeChecker, expression: Expression): boolean {
  if (isNameOnly(expression) || isPassedOn(expression) || isHarmless(expression)) return false;
  const type = typeCheck.getTypeAtLocation(expression);
  const parent = expression.parent;
  const hasMemberUsage =
    (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) || ts.isCallExpression(parent)) &&
    parent.expression === expression;
  if (hasMemberUsage) return isAny(type);
  const expected = typeCheck.getContextualType(expression);
  return expected === undefined ? isAny(type) : isLeak(typeCheck, type, expected);
}

function hasTypeError(program: Program, sourceFile: SourceFile): boolean {
  return program.getSemanticDiagnostics(sourceFile).some((diagnostic) => diagnostic.code !== UNTYPED_IMPORT_CODE);
}

/** Every place in the sources where an `any` is used as a known type. */
export function anyLeaks(program: Program, root: string, sourceFiles: readonly string[]): CheckDiagnostic[] {
  const typeCheck = program.getTypeChecker();
  const findings: CheckDiagnostic[] = [];
  for (const file of sourceFiles) {
    const sourceFile = program.getSourceFile(join(root, file));
    // A type the compiler could not resolve reads as `any` too; its own error comes first.
    if (!sourceFile || hasTypeError(program, sourceFile)) continue;
    const visit = (node: Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
      if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
      if (ts.isExpression(node) && isLeaking(typeCheck, node)) {
        const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        findings.push({
          ruleId: CHECK_RULES.anyLeak.id,
          file,
          line: position.line + 1,
          column: position.character + 1,
          message: CHECK_RULES.anyLeak.message,
          fixRecipe: CHECK_RULES.anyLeak.fixRecipe,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return findings;
}
