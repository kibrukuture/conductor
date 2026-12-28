import type { Expression, Identifier, Node, TypeNode } from "typescript/ast";
import * as ts from "typescript/ast";
import { CHECK_RULES, type CheckRule } from "#src/capabilities/enforcement/domain/rule-catalog.ts";

/** What a name says about the thing it names, judged where the name is given. */
const K = ts.SyntaxKind;

/** Words that fit everything, so they say nothing. */
const EMPTY_WORDS: ReadonlySet<string> = new Set([
  "data",
  "result",
  "results",
  "value",
  "values",
  "item",
  "items",
  "temp",
  "tmp",
  "obj",
  "arr",
  "cb",
  "res",
  "val",
  "stuff",
  "thing",
  "info",
]);
const QUESTION_WORDS: ReadonlySet<string> = new Set([
  "is",
  "has",
  "can",
  "should",
  "will",
  "was",
  "did",
  "needs",
  "allows",
  "supports",
]);
const TIME_WORDS: ReadonlySet<string> = new Set([
  "timeout",
  "delay",
  "duration",
  "interval",
  "ttl",
  "elapsed",
  "latency",
  "deadline",
  "expiry",
]);
const COMPARISONS: ReadonlySet<ts.SyntaxKind> = new Set([
  K.EqualsEqualsEqualsToken,
  K.ExclamationEqualsEqualsToken,
  K.LessThanToken,
  K.GreaterThanToken,
  K.LessThanEqualsToken,
  K.GreaterThanEqualsToken,
]);
/** Names a web framework looks for in a file. */
const FRAMEWORK_NAMES: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "dynamicParams",
  "experimental_ppr",
]);
const QUESTION_METHODS = /^(?:is|has|some|every|includes|startsWith|endsWith|test)$/;
/** A callback over a list: the list next to it says what its one parameter is. */
const LIST_METHODS = /^(?:map|filter|flatMap|forEach|some|every|find|findIndex|findLast|reduce|sort|toSorted)$/;

export function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/** Whoever calls the object, or the type it has to fit, decided what its members are called. */
function isNamedElsewhere(declarationNode: Node): boolean {
  if (!ts.isMethodDeclaration(declarationNode) && !ts.isPropertyDeclaration(declarationNode)) return false;
  const owner = declarationNode.parent;
  return !ts.isClassLikeDeclaration(owner) || owner.heritageClauses !== undefined;
}

type NameKind = "variable" | "parameter" | "property" | "function" | "type";

interface NameSite {
  readonly kind: NameKind;
  readonly type: TypeNode | undefined;
  readonly initializer: Expression | undefined;
}

/** What this identifier is the new name of, or null when it only uses a name. */
function nameSiteOf(node: Identifier): NameSite | null {
  const parent = node.parent;
  if (!("name" in parent) || parent.name !== node || isNamedElsewhere(parent)) return null;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isParameterDeclaration(parent)) {
    const kind = ts.isParameterDeclaration(parent)
      ? "parameter"
      : ts.isPropertyDeclaration(parent)
        ? "property"
        : "variable";
    return { kind, type: parent.type, initializer: parent.initializer };
  }
  const site = { type: undefined, initializer: undefined };
  if (ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) return { ...site, kind: "function" };
  const isType =
    ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent) || ts.isClassLikeDeclaration(parent);
  return isType ? { ...site, kind: "type" } : null;
}

function isYesNoType(type: TypeNode): boolean {
  if (type.kind === K.BooleanKeyword) return true;
  if (!ts.isUnionTypeNode(type)) return false;
  const others = type.types.filter((part) => part.kind !== K.BooleanKeyword);
  const isOnlyMissing = others.every((part) => part.kind === K.UndefinedKeyword || part.getText() === "null");
  return others.length < type.types.length && isOnlyMissing;
}

function isYesNoExpression(expression: Expression): boolean {
  if (expression.kind === K.TrueKeyword || expression.kind === K.FalseKeyword) return true;
  if (ts.isPrefixUnaryExpression(expression)) return expression.operator === K.ExclamationToken;
  if (ts.isBinaryExpression(expression)) return COMPARISONS.has(expression.operatorToken.kind);
  if (!ts.isCallExpression(expression) || !ts.isPropertyAccessExpression(expression.expression)) return false;
  return QUESTION_METHODS.test(expression.expression.name.text);
}

function isYesNo(site: NameSite): boolean {
  if (site.type) return isYesNoType(site.type);
  return site.initializer !== undefined && isYesNoExpression(site.initializer);
}

/** A bare number of some unit, or a name whose type nobody wrote down. */
function isNumberLike(site: NameSite): boolean {
  if (site.type) return site.type.kind === K.NumberKeyword;
  return site.initializer !== undefined && ts.isNumericLiteral(site.initializer);
}

/** `order: Order[]`: the name ends in the word for one of them. */
function isNamedAsOne(lastWord: string, type: TypeNode | undefined): boolean {
  if (!type) return false;
  if (ts.isTypeOperatorNode(type)) return isNamedAsOne(lastWord, type.type);
  if (!ts.isArrayTypeNode(type) || !ts.isTypeReferenceNode(type.elementType)) return false;
  return wordsOf(type.elementType.typeName.getText()).at(-1) === lastWord;
}

/** Nothing is known about it yet, so `value` is the whole truth. */
function isUnknown(type: TypeNode | undefined): boolean {
  if (!type) return false;
  return type.kind === K.UnknownKeyword || (ts.isTypeReferenceNode(type) && /^[A-Z]$/.test(type.getText()));
}

function isListCallback(node: Node): boolean {
  const callback = node.parent;
  if (!ts.isArrowFunction(callback) || !ts.isCallExpression(callback.parent)) return false;
  const callee = callback.parent.expression;
  return ts.isPropertyAccessExpression(callee) && LIST_METHODS.test(callee.name.text);
}

/** In a .tsx file a component is a function or constant, and JSX wants it written large. */
function hasRightCase(name: string, kind: NameKind, file: string): boolean {
  if (name.startsWith("_") || name.startsWith("$")) return true;
  const isLarge = /^[A-Z][A-Za-z0-9]*$/.test(name);
  if (kind === "type") return isLarge;
  if (/^[a-z][A-Za-z0-9]*$/.test(name)) return true;
  if (isLarge && file.endsWith(".tsx")) return true;
  return kind !== "function" && /^[A-Z][A-Z0-9_]*$/.test(name);
}

/** The rule a newly given name breaks, or null. */
export function nameRule(node: Node, file: string): CheckRule | null {
  if (!ts.isIdentifier(node)) return null;
  const name = node.text;
  const site = nameSiteOf(node);
  if (!site || name === "this" || FRAMEWORK_NAMES.has(name)) return null;
  if (!hasRightCase(name, site.kind, file)) return CHECK_RULES.nameCase;
  if (site.kind === "type" || name.length === 1 || name.startsWith("_")) return null;
  const words = wordsOf(name);
  const firstWord = words[0] ?? "";
  const lastWord = words.at(-1) ?? "";
  const isExplained = isUnknown(site.type) || (site.kind === "parameter" && isListCallback(node.parent));
  if (!isExplained && words.some((word) => EMPTY_WORDS.has(word))) return CHECK_RULES.emptyName;
  if (site.kind === "function") return null;
  if (isYesNo(site)) return QUESTION_WORDS.has(firstWord) ? null : CHECK_RULES.questionName;
  if (TIME_WORDS.has(lastWord) && isNumberLike(site)) return CHECK_RULES.unitName;
  return isNamedAsOne(lastWord, site.type) ? CHECK_RULES.listName : null;
}
