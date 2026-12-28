import type { Expression, Identifier, Node } from "typescript/ast";
import * as ts from "typescript/ast";
import { type Checker, IndexKind, SignatureKind, type Type, TypeFlags } from "typescript/sync";
import type { AppProgram, Question } from "#src/capabilities/enforcement/application/compiler.ts";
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
  TypeFlags.StringLiteral |
  TypeFlags.NumberLiteral |
  TypeFlags.BooleanLiteral |
  TypeFlags.EnumLiteral |
  TypeFlags.Null |
  TypeFlags.Undefined;
const MISSING_FLAGS = TypeFlags.Null | TypeFlags.Undefined | TypeFlags.Void;

function* unionParts(type: Type): Question<readonly Type[]> {
  return type.isUnionType() ? yield* type.getTypes.gen() : [type];
}

/** A number that can be 0. A union of other literals, like `1 | 2`, cannot. */
function* hasZero(checker: Checker, parts: readonly Type[]): Question<boolean> {
  for (const part of parts) {
    if ((part.flags & TypeFlags.NumberLiteral) !== 0) {
      if ((yield* checker.typeToString.gen(part)) === "0") return true;
    } else if ((part.flags & (TypeFlags.NumberLike | TypeFlags.BigIntLike)) !== 0) return true;
  }
  return false;
}

function isMissable(parts: readonly Type[]): boolean {
  return parts.some((part) => (part.flags & MISSING_FLAGS) !== 0);
}

function* isPromise(checker: Checker, type: Type): Question<boolean> {
  for (const part of yield* unionParts(type)) {
    if ((part.flags & (TypeFlags.Object | TypeFlags.Intersection)) === 0) continue;
    if (yield* checker.getPropertyOfType.gen(part, "then")) return true;
  }
  return false;
}

/** A promise, or a list of them. */
function* isWork(checker: Checker, type: Type): Question<boolean> {
  if (yield* isPromise(checker, type)) return true;
  if ((type.flags & TypeFlags.Object) === 0 || !(yield* checker.isArrayLikeType.gen(type))) return false;
  const entry = yield* checker.getIndexTypeOfType.gen(type, IndexKind.Number);
  return entry !== undefined && (yield* isPromise(checker, entry));
}

/** A place whose text leaves something open that the type of one expression decides. */
interface OpenPlace {
  readonly typed: Expression;
  /** Places with the same key and the same type have the same answer. Null when more than the type counts. */
  readonly key: string | null;
  /** A type with none of these flags cannot be meant, so nothing more is asked about it. */
  readonly flags: TypeFlags;
  readonly ask: (checker: Checker, type: Type) => Question<boolean>;
}

const OBJECT_FLAGS = TypeFlags.Object | TypeFlags.Union | TypeFlags.Intersection;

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

/** The places after its declaration where a name is handed on, as far as the text tells. */
function usesOf(name: Identifier): Identifier[] {
  const uses: Identifier[] = [];
  const visit = (node: Node): void => {
    if (ts.isIdentifier(node) && node !== name && node.text === name.text && !isGlance(node)) uses.push(node);
    node.forEachChild(visit);
  };
  visit(homeOf(name));
  return uses;
}

/** `const work = save()` and then nobody waits for `work`: a name does not catch a failure. */
function shelvedWork(node: Node): OpenPlace | null {
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return null;
  const { name, initializer } = node;
  const statement = node.parent.parent;
  const isExported = ts.isVariableStatement(statement) && statement.modifiers !== undefined;
  if (isExported || hasFailureHandler(initializer)) return null;
  function* ask(checker: Checker, type: Type): Question<boolean> {
    if (!(yield* isWork(checker, type))) return false;
    const uses = usesOf(name);
    // `{ work }` hands it on, and its name there stands for the new field.
    if (uses.some((use) => ts.isShorthandPropertyAssignment(use.parent))) return false;
    const [own, ...used] = yield* checker.getSymbolAtLocation.gen([name, ...uses]);
    return !used.some((symbol) => symbol?.id === own?.id);
  }
  return { typed: initializer, key: null, flags: OBJECT_FLAGS, ask };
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
function* isInputList(checker: Checker, name: Identifier, type: Type): Question<boolean> {
  const declaration = (yield* checker.getSymbolAtLocation.gen(name))?.valueDeclaration;
  if (declaration?.kind !== K.Parameter) return false;
  const parameter = yield* declaration.resolve.gen();
  if (!parameter || !ts.isParameterDeclaration(parameter) || parameter.dotDotDotToken) return false;
  for (const part of yield* unionParts(type)) if (yield* checker.isArrayLikeType.gen(part)) return true;
  return false;
}

/** The list this changes in place, when it is one with a name. */
function changedList(node: Node): Identifier | null {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const { name, expression } = node.expression;
    return CHANGING_METHODS.has(name.text) && ts.isIdentifier(expression) ? expression : null;
  }
  if (!ts.isBinaryExpression(node) || !ts.isElementAccessExpression(node.left)) return null;
  const operator = node.operatorToken.kind;
  const hasSetOperator = operator >= K.FirstAssignment && operator <= K.LastAssignment;
  return hasSetOperator && ts.isIdentifier(node.left.expression) ? node.left.expression : null;
}

function changedInput(node: Node): OpenPlace | null {
  const list = changedList(node);
  if (!list) return null;
  return { typed: list, key: null, flags: OBJECT_FLAGS, ask: (checker, type) => isInputList(checker, list, type) };
}

/** `list.forEach(async ...)`: nobody waits for the work, and nobody sees it fail. */
function lostInLoop(node: Node): OpenPlace | null {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null;
  const [callback] = node.arguments;
  if (node.expression.name.text !== "forEach" || !callback) return null;
  function* ask(checker: Checker, type: Type): Question<boolean> {
    for (const signature of yield* checker.getSignaturesOfType.gen(type, SignatureKind.Call)) {
      if (yield* isPromise(checker, yield* signature.getReturnType.gen())) return true;
    }
    return false;
  }
  return { typed: callback, key: "loop", flags: OBJECT_FLAGS, ask };
}

/** The words of a union no `case` names, when there is no `default`. */
function openCase(node: Node): OpenPlace | null {
  if (!ts.isSwitchStatement(node)) return null;
  const { clauses } = node.caseBlock;
  if (clauses.some((clause) => ts.isDefaultClause(clause))) return null;
  function* ask(checker: Checker, type: Type): Question<boolean> {
    const parts = yield* unionParts(type);
    if (parts.length < 2 || !parts.every((part) => (part.flags & CLOSED_FLAGS) !== 0)) return false;
    const named = new Set<string>();
    for (const clause of clauses) {
      if (!ts.isCaseClause(clause)) continue;
      const cased = yield* unionParts(yield* checker.getTypeAtLocation.gen(clause.expression));
      for (const part of cased) named.add(yield* checker.typeToString.gen(part));
    }
    for (const part of parts) if (!named.has(yield* checker.typeToString.gen(part))) return true;
    return false;
  }
  return { typed: node.expression, key: null, flags: TypeFlags.Union | TypeFlags.Boolean, ask };
}

/** An object whose only text is the one every object has. */
function* isWithoutText(checker: Checker, type: Type): Question<boolean> {
  for (const part of yield* unionParts(type)) {
    if ((part.flags & TypeFlags.Object) === 0 || (yield* checker.isArrayLikeType.gen(part))) continue;
    // Errors and patterns do print well; the compiler's own types leave that out.
    if (yield* checker.getPropertyOfType.gen(part, "stack")) continue;
    if ((yield* part.getSymbol.gen())?.name === "RegExp") continue;
    const textMethod = yield* checker.getPropertyOfType.gen(part, "toString");
    const owner = textMethod && (yield* textMethod.getParent.gen());
    if (!owner || owner.name === "Object") return true;
  }
  return false;
}

function objectText(node: Node): OpenPlace | null {
  if (!ts.isExpression(node)) return null;
  const parent = node.parent;
  const isInTemplate = ts.isTemplateSpan(parent) && !ts.isTaggedTemplateExpression(parent.parent.parent);
  const isConverted =
    ts.isCallExpression(parent) && node !== parent.expression && parent.expression.getText() === "String";
  if (!isInTemplate && !isConverted) return null;
  return { typed: node, key: "text", flags: OBJECT_FLAGS, ask: isWithoutText };
}

/** Work that is started as a line of its own. */
function startedWork(node: Node): OpenPlace | null {
  if (!ts.isExpressionStatement(node)) return null;
  const { expression } = node;
  if (ts.isVoidExpression(expression) || hasFailureHandler(expression)) return null;
  return { typed: expression, key: "work", flags: OBJECT_FLAGS, ask: isWork };
}

function numberCondition(node: Node): OpenPlace | null {
  if (!ts.isExpression(node) || !isCondition(node) || isCount(node)) return null;
  const isReplaced = isFallback(node);
  function* ask(checker: Checker, type: Type): Question<boolean> {
    const parts = yield* unionParts(type);
    return (isMissable(parts) || isReplaced) && (yield* hasZero(checker, parts));
  }
  return {
    typed: node,
    key: `number ${isReplaced}`,
    flags: TypeFlags.Union | TypeFlags.NumberLike | TypeFlags.BigIntLike,
    ask,
  };
}

/** What the text of a node leaves open, and only its types can tell. Most nodes leave nothing open. */
const TRAPS: readonly { readonly rule: CheckRule; readonly openAt: (node: Node) => OpenPlace | null }[] = [
  { rule: CHECK_RULES.forgottenPromise, openAt: startedWork },
  { rule: CHECK_RULES.forgottenPromise, openAt: lostInLoop },
  { rule: CHECK_RULES.forgottenPromise, openAt: shelvedWork },
  { rule: CHECK_RULES.openSwitch, openAt: openCase },
  { rule: CHECK_RULES.objectText, openAt: objectText },
  { rule: CHECK_RULES.changedInput, openAt: changedInput },
  { rule: CHECK_RULES.numberCondition, openAt: numberCondition },
];

interface Suspicion {
  readonly place: OpenPlace;
  readonly rule: CheckRule;
  readonly file: string;
  readonly node: Node;
}

export function typedTraps(app: AppProgram, files: readonly string[]): CheckDiagnostic[] {
  const suspicions: Suspicion[] = [];
  for (const file of files) {
    const visit = (node: Node): void => {
      for (const { rule, openAt } of TRAPS) {
        const place = openAt(node);
        if (place) suspicions.push({ place, rule, file, node });
      }
      node.forEachChild(visit);
    };
    app.sources.get(file)?.forEachChild(visit);
  }
  const types = app.typesAt(suspicions.map(({ place }) => place.typed));
  const open = suspicions.flatMap((suspicion, index) => {
    const type = types[index];
    return type && (type.flags & suspicion.place.flags) !== 0 ? [{ ...suspicion, type, index }] : [];
  });
  const answers = app.askOnce(
    open,
    ({ place, type, index }) => (place.key === null ? `place ${index}` : `${place.key} ${type.id}`),
    ({ place, type }) => place.ask(app.checker, type),
  );
  return open
    .filter((_entry, index) => answers[index])
    .map(({ rule: { id, message, fixRecipe }, file, node }) => {
      const source = node.getSourceFile();
      const position = source.getLineAndCharacterOfPosition(node.getStart(source));
      return { ruleId: id, file, line: position.line + 1, column: position.character + 1, message, fixRecipe };
    });
}
