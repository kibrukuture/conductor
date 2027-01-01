import { posix } from "node:path";
import type { Expression, Identifier, Node, Statement } from "typescript/ast";
import * as ts from "typescript/ast";
import { CHECK_RULES, type CheckRule } from "#src/capabilities/enforcement/domain/rule-catalog.ts";

/** Code that compiles and still does the wrong thing: the traps of JavaScript itself. */
const K = ts.SyntaxKind;

/** Test code: it ships to nobody, and nothing that ships may use it. */
export const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|^proofs\/ways\/|\.(?:test|spec)\.tsx?$/;

const RELATIVE_PATH = /^\.\.?(?:\/|$)/;

/** Names that build or change code while it runs, so no check can follow them. */
const DYNAMIC_NAMES: ReadonlySet<string> = new Set(["eval", "arguments", "Proxy", "Reflect", "__proto__"]);
const DYNAMIC_OBJECT_METHODS: ReadonlySet<string> = new Set([
  "assign",
  "defineProperty",
  "defineProperties",
  "setPrototypeOf",
]);

/** The path an import or export names, when the node is one. */
export function importedPath(node: Node): Expression | null {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier ?? null;
  if (ts.isCallExpression(node) && node.expression.kind === K.ImportKeyword) return node.arguments[0] ?? null;
  return null;
}

/** What to write instead of a relative path, worked out from where the file is. */
function relativeImportRule(path: string, file: string, packageDir: string): CheckRule {
  const rule = CHECK_RULES.relativeImport;
  const target = posix.relative(packageDir, posix.join(posix.dirname(file), path));
  if (target.startsWith("..")) {
    return {
      ...rule,
      message: `${rule.message}: "${path}" leaves the package`,
      fixRecipe: "Import the other package by its name, and list it in this package's package.json.",
    };
  }
  const [folder, ...rest] = target.split("/");
  const hasFolderPath = folder !== undefined && rest.length > 0;
  const name = hasFolderPath ? `#${folder}/${rest.join("/")}` : `#root/${target}`;
  const mappingText = hasFolderPath ? `"#${folder}/*": "./${folder}/*"` : `"#root/*": "./*"`;
  const manifest = posix.join(packageDir, "package.json");
  return {
    ...rule,
    message: `${rule.message}: "${path}"`,
    fixRecipe: `Write "${name}". ${manifest} needs "imports": { ${mappingText} } for it.`,
  };
}

function importRule(node: Node, file: string, packageDir: string): CheckRule | null {
  const path = importedPath(node);
  if (!path) return null;
  if (!ts.isStringLiteralLikeNode(path)) return CHECK_RULES.importPath;
  return RELATIVE_PATH.test(path.text) ? relativeImportRule(path.text, file, packageDir) : null;
}

/** Whether the name is used as a value here, not only as the name of a member. */
function isReadHere(nameIdentifier: Identifier): boolean {
  const parent = nameIdentifier.parent;
  if (ts.isPropertyAccessExpression(parent)) return parent.name !== nameIdentifier;
  if (ts.isBindingElement(parent)) return parent.initializer === nameIdentifier;
  return !("name" in parent && parent.name === nameIdentifier) || ts.isShorthandPropertyAssignment(parent);
}

function isDynamicCode(node: Node): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    if (node.name.text === "__proto__") return true;
    return (
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Object" &&
      DYNAMIC_OBJECT_METHODS.has(node.name.text)
    );
  }
  if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
    return ts.isIdentifier(node.expression) && node.expression.text === "Function";
  }
  return ts.isIdentifier(node) && DYNAMIC_NAMES.has(node.text) && isReadHere(node);
}

function unwrapped(expression: Expression): Expression {
  if (ts.isParenthesizedExpression(expression) || ts.isAwaitExpression(expression)) {
    return unwrapped(expression.expression);
  }
  return expression;
}

/** A thrownNode value that can be seen not to be an error: text, a plain object, nothing. */
function isPlainThrow(node: Node): boolean {
  if (!ts.isThrowStatement(node)) return false;
  const thrownNode = unwrapped(node.expression);
  if (ts.isBinaryExpression(thrownNode)) return thrownNode.operatorToken.kind === K.PlusToken;
  return (
    ts.isStringLiteralLikeNode(thrownNode) ||
    ts.isTemplateExpression(thrownNode) ||
    ts.isNumericLiteral(thrownNode) ||
    ts.isObjectLiteralExpression(thrownNode) ||
    ts.isArrayLiteralExpression(thrownNode) ||
    thrownNode.kind === K.NullKeyword ||
    (ts.isIdentifier(thrownNode) && thrownNode.text === "undefined")
  );
}

function isExported(topStatement: Statement): boolean {
  if (ts.isExportDeclaration(topStatement) || ts.isExportAssignment(topStatement)) return true;
  return (
    ts.canHaveModifiers(topStatement) &&
    topStatement.getModifiers()?.some((modifier) => modifier.kind === K.ExportKeyword) === true
  );
}

/** `let` at the top of a file others import: every importer shares it. A script nobody imports may have one. */
function isModuleState(node: Node): boolean {
  if (!ts.isVariableStatement(node) || !ts.isSourceFile(node.parent)) return false;
  return (node.declarationList.flags & ts.NodeFlags.Let) !== 0 && node.parent.statements.some(isExported);
}

/** The one expression a function consists of, or null when it does more. */
function onlyExpression(bodyNode: Node): Expression | null {
  if (!ts.isBlock(bodyNode)) return ts.isExpression(bodyNode) ? unwrapped(bodyNode) : null;
  const [statement, ...rest] = bodyNode.statements;
  if (!statement || rest.length > 0) return null;
  const hasOneNode = ts.isReturnStatement(statement) || ts.isExpressionStatement(statement);
  return hasOneNode && statement.expression ? unwrapped(statement.expression) : null;
}

/** A function that does nothing but call itself never ends. */
function isSelfCall(node: Node): boolean {
  const isFunction = ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node);
  if (!isFunction || !node.body) return false;
  const nameNode = ts.isArrowFunction(node)
    ? ts.isVariableDeclaration(node.parent)
      ? node.parent.name
      : null
    : node.name;
  if (!nameNode || !ts.isIdentifier(nameNode)) return false;
  const callNode = onlyExpression(node.body);
  if (!callNode || !ts.isCallExpression(callNode)) return false;
  const calleeNode = callNode.expression;
  if (ts.isMethodDeclaration(node)) {
    return (
      ts.isPropertyAccessExpression(calleeNode) &&
      calleeNode.expression.kind === K.ThisKeyword &&
      calleeNode.name.text === nameNode.text
    );
  }
  const isShadowed = node.parameters.some((parameter) => parameter.name.getText() === nameNode.text);
  return ts.isIdentifier(calleeNode) && calleeNode.text === nameNode.text && !isShadowed;
}

/** `z.any()`: a schema that lets everything through. */
function isLooseSchema(node: Node): boolean {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  const { expression, name } = node.expression;
  return ts.isIdentifier(expression) && expression.text === "z" && name.text === "any";
}

const CHANGING_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([K.PlusPlusToken, K.MinusMinusToken]);

/** Whether running this can be noticed by anyone: it calls, changes, throws, hands back or goes elsewhere. */
function hasEffect(node: Node): boolean {
  if (ts.isFunctionLike(node)) return false;
  const isChange =
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= K.FirstAssignment &&
    node.operatorToken.kind <= K.LastAssignment;
  const isStep =
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && CHANGING_OPERATORS.has(node.operator);
  if (ts.isReturnStatement(node)) return node.expression !== undefined || isWayOut(node);
  if (ts.isContinueStatement(node)) return isWayOut(node);
  return (
    isChange ||
    isStep ||
    ts.isCallExpression(node) ||
    ts.isNewExpression(node) ||
    ts.isTaggedTemplateExpression(node) ||
    ts.isDeleteExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isYieldExpression(node) ||
    ts.isThrowStatement(node) ||
    ts.isBreakStatement(node) ||
    node.forEachChild(hasEffect) === true
  );
}

/** A bare `return` or `continue` skips something, unless it stands where the function or loop ends anyway. */
function isWayOut(node: Node): boolean {
  const parent = node.parent;
  if (ts.isFunctionLike(parent) || ts.isIterationStatement(parent, false)) return false;
  if (ts.isBlock(parent) && parent.statements.at(-1) !== node) return true;
  return ts.isSourceFile(parent) || isWayOut(parent);
}

/** What `.catch(() => undefined)` is called on, or null when the node is something else or the handler does something. */
export function silencedPromise(node: Node): Expression | null {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null;
  const [handler] = node.arguments;
  if (node.expression.name.text !== "catch" || !handler || !ts.isArrowFunction(handler)) return null;
  return hasEffect(handler.body) ? null : node.expression.expression;
}

/**
 * `run().catch(() => undefined)` when nobody looks at the outcome: the failure is
 * gone. On a promise that has a name it only says that someone else waits for it,
 * and the rule on forgotten promises sees to it that someone does.
 */
function isSilencedPromise(node: Node): boolean {
  const promise = silencedPromise(node);
  if (!promise || ts.isIdentifier(promise) || ts.isPropertyAccessExpression(promise)) return false;
  const isUsed = (used: Node): boolean => {
    const parent = used.parent;
    // `void` throws the outcome away wherever it stands, also as the body of a function.
    if (ts.isVoidExpression(parent)) return false;
    if (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent)) return isUsed(parent);
    return !ts.isExpressionStatement(parent);
  };
  return !isUsed(node);
}

/** Signs after which the right side may still run something. */
const GOING_ON: ReadonlySet<ts.SyntaxKind> = new Set([
  K.AmpersandAmpersandToken,
  K.BarBarToken,
  K.QuestionQuestionToken,
  K.CommaToken,
]);

/**
 * A line that only names something, such as `names.length;`. `void` in front says
 * that reading it is the point, and a text on its own is an order to the runtime.
 */
function isIdleLine(node: Node): boolean {
  if (!ts.isExpressionStatement(node) || ts.isStringLiteral(node.expression)) return false;
  const { expression } = node;
  if (ts.isVoidExpression(expression) || isInSilentCatch(node)) return false;
  // `load() === 2;` calls something, and asks a question nobody hears the answer to.
  const isUnheard = ts.isBinaryExpression(expression) && !GOING_ON.has(expression.operatorToken.kind);
  return !hasEffect(expression) || (isUnheard && expression.operatorToken.kind < K.FirstAssignment);
}

/** The whole block is reported already. */
function isInSilentCatch(node: Node): boolean {
  const clause = ts.findAncestor(node, ts.isCatchClause);
  return clause !== undefined && !clause.block.statements.some(hasEffect);
}

/** The trap a node falls into, or null. `packageDir` is the folder of the package.json that covers the file. */
export function trapRule(node: Node, file: string, packageDir: string): CheckRule | null {
  const importFinding = importRule(node, file, packageDir);
  if (importFinding) return importFinding;
  if (isDynamicCode(node)) return CHECK_RULES.dynamicCode;
  if (ts.isCatchClause(node) && !node.block.statements.some(hasEffect)) return CHECK_RULES.emptyCatch;
  if (isSilencedPromise(node)) return CHECK_RULES.emptyCatch;
  if (isIdleLine(node)) return CHECK_RULES.idleLine;
  if (isLooseSchema(node)) return CHECK_RULES.looseSchema;
  if (isPlainThrow(node)) return CHECK_RULES.plainThrow;
  if (isModuleState(node)) return CHECK_RULES.moduleState;
  if (isSelfCall(node)) return CHECK_RULES.selfCall;
  return null;
}
