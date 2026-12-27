import { join } from "node:path";
import type { Expression, Identifier, Node, Program, Type, TypeChecker } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { silencedPromise } from "#src/capabilities/enforcement/application/trap-rules.ts";
import { CHECK_RULES, type CheckRule } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";

/** Traps the compiler accepts and only the types can show. */
const K = ts.SyntaxKind;
const CHANGING_METHODS: ReadonlySet<string> = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
]);
/** Types with a fixed number of values. */
const CLOSED_FLAGS =
  ts.TypeFlags.StringLiteral |
  ts.TypeFlags.NumberLiteral |
  ts.TypeFlags.BooleanLiteral |
  ts.TypeFlags.EnumLiteral |
  ts.TypeFlags.Null |
  ts.TypeFlags.Undefined;
const MISSING_FLAGS = ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void;

function unionParts(type: Type): readonly Type[] {
  return type.isUnion() ? type.types : [type];
}

/** A number that can be 0. A union of other literals, like `1 | 2`, cannot. */
function hasZero(typeCheck: TypeChecker, type: Type): boolean {
  return unionParts(type).some((part) => {
    if ((part.flags & ts.TypeFlags.NumberLiteral) !== 0) return typeCheck.typeToString(part) === "0";
    return (part.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike)) !== 0;
  });
}

function isMissable(type: Type): boolean {
  return unionParts(type).some((part) => (part.flags & MISSING_FLAGS) !== 0);
}

function isPromise(typeCheck: TypeChecker, type: Type): boolean {
  return unionParts(type).some((part) => {
    return (part.flags & ts.TypeFlags.Any) === 0 && typeCheck.getPropertyOfType(part, "then") !== undefined;
  });
}

/** A promise, or a list of them. */
function isWork(typeCheck: TypeChecker, type: Type): boolean {
  if (isPromise(typeCheck, type)) return true;
  const entry = typeCheck.isArrayLikeType(type) ? typeCheck.getIndexTypeOfType(type, ts.IndexKind.Number) : undefined;
  return entry !== undefined && isPromise(typeCheck, entry);
}

/** Looks at the name and hands it to nobody: `void work`, `typeof work`, `work === other`, `if (work)`. */
function isGlance(use: Identifier): boolean {
  const parent = use.parent;
  if (ts.isVoidExpression(parent) || ts.isTypeOfExpression(parent) || ts.isExpressionStatement(parent)) return true;
  if (ts.isPropertyAccessExpression(parent)) {
    return parent.expression === use && (parent.name.text === "length" || silencedPromise(parent.parent) === use);
  }
  const isCompared =
    ts.isBinaryExpression(parent) &&
    (parent.operatorToken.kind === K.EqualsEqualsEqualsToken ||
      parent.operatorToken.kind === K.ExclamationEqualsEqualsToken);
  return isCompared || isCondition(use);
}

/** The function or file a variable lives in. */
function homeOf(node: Node): Node {
  return ts.isSourceFile(node) || ts.isFunctionLike(node) ? node : homeOf(node.parent);
}

/** `const work = save()` and then nobody waits for `work`: a name does not catch a failure. */
function isShelvedWork(typeCheck: TypeChecker, node: Node): boolean {
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return false;
  const statement = node.parent.parent;
  const isExported = ts.isVariableStatement(statement) && statement.modifiers !== undefined;
  if (isExported || hasFailureHandler(node.initializer)) return false;
  if (!isWork(typeCheck, typeCheck.getTypeAtLocation(node.initializer))) return false;
  const name = node.name;
  const symbol = typeCheck.getSymbolAtLocation(name);
  const isHandedOn = (child: Node): boolean => {
    const isUse = ts.isIdentifier(child) && child !== name && child.text === name.text;
    if (isUse && !isGlance(child)) {
      const isShorthand = ts.isShorthandPropertyAssignment(child.parent);
      if (isShorthand || typeCheck.getSymbolAtLocation(child) === symbol) return true;
    }
    return ts.forEachChild(child, isHandedOn) === true;
  };
  return !isHandedOn(homeOf(node));
}

/** `p.catch(...)` and `p.then(done, failed)` say what a failure means. */
function hasFailureHandler(expression: Expression): boolean {
  if (!ts.isCallExpression(expression) || !ts.isPropertyAccessExpression(expression.expression)) return false;
  const { text } = expression.expression.name;
  if (text === "catch") return expression.arguments.length > 0;
  if (text === "then") return expression.arguments.length > 1;
  return text === "finally" && hasFailureHandler(expression.expression.expression);
}

/** The expression is only asked whether it counts as true. */
function isCondition(expression: Expression): boolean {
  const parent = expression.parent;
  if (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) {
    return parent.expression === expression;
  }
  if (ts.isConditionalExpression(parent) || ts.isForStatement(parent)) return parent.condition === expression;
  if (ts.isPrefixUnaryExpression(parent)) return parent.operator === K.ExclamationToken;
  if (!ts.isBinaryExpression(parent) || parent.left !== expression) return false;
  return parent.operatorToken.kind === K.AmpersandAmpersandToken || parent.operatorToken.kind === K.BarBarToken;
}

/** A list that is missing and a list that is empty both hold nothing. */
function isCount(expression: Expression): boolean {
  return ts.isPropertyAccessExpression(expression) && /^(?:length|size)$/.test(expression.name.text);
}

/** `count || 5` also replaces a real 0. Inside a condition nothing is replaced. */
function isFallback(expression: Expression): boolean {
  // In a sort, `a.age - b.age || ...` goes on when both are equal. That is what 0 means there.
  if (ts.isBinaryExpression(expression) || ts.isCallExpression(expression)) return false;
  const parent = expression.parent;
  if (!ts.isBinaryExpression(parent) || parent.left !== expression) return false;
  return parent.operatorToken.kind === K.BarBarToken && !isOnlyTested(parent);
}

function isOnlyTested(expression: Expression): boolean {
  const parent = expression.parent;
  if (ts.isParenthesizedExpression(parent)) return isOnlyTested(parent);
  if (ts.isBinaryExpression(parent)) {
    const hasTestOperator =
      parent.operatorToken.kind === K.BarBarToken || parent.operatorToken.kind === K.AmpersandAmpersandToken;
    return hasTestOperator && isOnlyTested(parent);
  }
  return isCondition(expression);
}

/** A list handed in as a parameter. A rest parameter is a new list of its own. */
function isInputList(typeCheck: TypeChecker, expression: Expression): boolean {
  if (!ts.isIdentifier(expression)) return false;
  const declarationNode = typeCheck.getSymbolAtLocation(expression)?.valueDeclaration;
  if (!declarationNode || !ts.isParameter(declarationNode) || declarationNode.dotDotDotToken) return false;
  return unionParts(typeCheck.getTypeAtLocation(expression)).some((part) => typeCheck.isArrayLikeType(part));
}

function isInputChange(typeCheck: TypeChecker, node: Node): boolean {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const { name, expression } = node.expression;
    return CHANGING_METHODS.has(name.text) && isInputList(typeCheck, expression);
  }
  if (!ts.isBinaryExpression(node) || !ts.isElementAccessExpression(node.left)) return false;
  const operator = node.operatorToken.kind;
  const hasSetOperator = operator >= K.FirstAssignment && operator <= K.LastAssignment;
  return hasSetOperator && isInputList(typeCheck, node.left.expression);
}

/** `list.forEach(async ...)`: nobody waits for the work, and nobody sees it fail. */
function isLostInLoop(typeCheck: TypeChecker, node: Node): boolean {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  const [callback] = node.arguments;
  if (node.expression.name.text !== "forEach" || !callback) return false;
  const signatures = typeCheck.getTypeAtLocation(callback).getCallSignatures();
  return signatures.some((signature) => isPromise(typeCheck, typeCheck.getReturnTypeOfSignature(signature)));
}

/** The words of a union no `case` names, when there is no `default`. */
function hasOpenCase(typeCheck: TypeChecker, node: Node): boolean {
  if (!ts.isSwitchStatement(node)) return false;
  const { clauses } = node.caseBlock;
  const parts = unionParts(typeCheck.getTypeAtLocation(node.expression));
  const isClosedSet = parts.length > 1 && parts.every((part) => (part.flags & CLOSED_FLAGS) !== 0);
  if (!isClosedSet || clauses.some((clause) => ts.isDefaultClause(clause))) return false;
  const named = new Set(
    clauses
      .flatMap((clause) => {
        return ts.isCaseClause(clause) ? unionParts(typeCheck.getTypeAtLocation(clause.expression)) : [];
      })
      .map((part) => typeCheck.typeToString(part)),
  );
  return parts.some((part) => !named.has(typeCheck.typeToString(part)));
}

/** An object whose only text is the one every object has. */
function isWithoutText(typeCheck: TypeChecker, type: Type): boolean {
  return unionParts(type).some((part) => {
    if ((part.flags & ts.TypeFlags.Object) === 0 || typeCheck.isArrayLikeType(part)) return false;
    // Errors and patterns do print well; the compiler's own types leave that out.
    if (typeCheck.getPropertyOfType(part, "stack") || part.symbol?.name === "RegExp") return false;
    const textMethod = typeCheck.getPropertyOfType(part, "toString");
    const owner = textMethod?.declarations?.[0]?.parent;
    return !owner || (ts.isInterfaceDeclaration(owner) && owner.name.text === "Object");
  });
}

function isObjectText(typeCheck: TypeChecker, node: Node): boolean {
  if (!ts.isExpression(node)) return false;
  const parent = node.parent;
  const isInTemplate = ts.isTemplateSpan(parent) && !ts.isTaggedTemplateExpression(parent.parent.parent);
  const isConverted =
    ts.isCallExpression(parent) && parent.expression.getText() === "String" && node !== parent.expression;
  return (isInTemplate || isConverted) && isWithoutText(typeCheck, typeCheck.getTypeAtLocation(node));
}

function typedRule(typeCheck: TypeChecker, node: Node): CheckRule | null {
  if (ts.isExpressionStatement(node)) {
    const { expression } = node;
    if (ts.isVoidExpression(expression) || hasFailureHandler(expression)) return null;
    return isWork(typeCheck, typeCheck.getTypeAtLocation(expression)) ? CHECK_RULES.forgottenPromise : null;
  }
  if (isLostInLoop(typeCheck, node) || isShelvedWork(typeCheck, node)) return CHECK_RULES.forgottenPromise;
  if (hasOpenCase(typeCheck, node)) return CHECK_RULES.openSwitch;
  if (isObjectText(typeCheck, node)) return CHECK_RULES.objectText;
  if (isInputChange(typeCheck, node)) return CHECK_RULES.changedInput;
  if (!ts.isExpression(node) || !isCondition(node)) return null;
  const type = typeCheck.getTypeAtLocation(node);
  if (isCount(node) || !hasZero(typeCheck, type)) return null;
  return isMissable(type) || isFallback(node) ? CHECK_RULES.numberCondition : null;
}

export function typedTraps(program: Program, root: string, sourceFiles: readonly string[]): CheckDiagnostic[] {
  const typeCheck = program.getTypeChecker();
  return sourceFiles.flatMap((file) => {
    const sourceFile = program.getSourceFile(join(root, file));
    if (!sourceFile) return [];
    const findings: CheckDiagnostic[] = [];
    const visit = (node: Node): void => {
      const rule = typedRule(typeCheck, node);
      if (rule) {
        const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        const { id, message, fixRecipe } = rule;
        findings.push({
          ruleId: id,
          file,
          line: position.line + 1,
          column: position.character + 1,
          message,
          fixRecipe,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return findings;
  });
}
