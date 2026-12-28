import type { Expression, Node, SourceFile } from "typescript/ast";
import * as ts from "typescript/ast";
import { type Checker, IndexKind, SignatureKind, type Symbol, type Type, TypeFlags } from "typescript/sync";
import type { AppProgram, Question } from "#src/capabilities/enforcement/application/compiler.ts";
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
  return (type.flags & TypeFlags.Any) !== 0;
}

/** An identifier that only names something: a declaration, a member, a property key. */
function isNameOnly(expression: Expression): boolean {
  const parent = expression.parent;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === expression;
  if (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) return parent.name === expression;
  if (ts.isVariableDeclaration(parent) || ts.isParameterDeclaration(parent)) return parent.name === expression;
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

/** How many layers a wrapped `any` is followed: a list of pairs in a record is three. */
const LEAK_DEPTH = 4;
/** An object with more fields than this is a library's own, and its fields are judged where they are read. */
const FIELD_LIMIT = 40;

/** What a `Map` or a `Set` holds, as its own `forEach` hands it out. */
function* heldType(checker: Checker, type: Type): Question<Type | undefined> {
  const loop = yield* checker.getPropertyOfType.gen(type, "forEach");
  const callback = loop && (yield* firstParameter(checker, loop));
  const held = callback && (yield* firstParameter(checker, callback));
  return held && (yield* checker.getTypeOfSymbol.gen(held));
}

function* firstParameter(checker: Checker, symbol: Symbol): Question<Symbol | undefined> {
  const [signature] = yield* checker.getSignaturesOfType.gen(
    yield* checker.getTypeOfSymbol.gen(symbol),
    SignatureKind.Call,
  );
  return signature && (yield* signature.getParameters.gen())[0];
}

/** Each part of a value next to the part its place expects: entries, what a promise settles to, fields. */
function* partsOf(checker: Checker, type: Type, expected: Type): Question<[Type, Type][]> {
  const readers: ((from: Type) => Question<Type | undefined>)[] = [
    (from) => checker.getIndexTypeOfType.gen(from, IndexKind.Number),
    (from) => checker.getIndexTypeOfType.gen(from, IndexKind.String),
  ];
  const name = (yield* type.getSymbol.gen())?.name;
  if (name === "Promise") readers.push((from) => checker.getAwaitedType.gen(from));
  if (name === "Map" || name === "Set") readers.push((from) => heldType(checker, from));
  const parts: [Type, Type][] = [];
  for (const read of readers) {
    const part = yield* read(type);
    const wanted = part && (yield* read(expected));
    if (part && wanted) parts.push([part, wanted]);
  }
  if (parts.length > 0) return parts;
  const fields = yield* checker.getPropertiesOfType.gen(expected);
  if (fields.length > FIELD_LIMIT) return [];
  if ((yield* checker.getSignaturesOfType.gen(type, SignatureKind.Call)).length > 0) return [];
  for (const field of fields) {
    const own = yield* checker.getPropertyOfType.gen(type, field.name);
    if (!own || own.id === field.id) continue;
    parts.push([yield* checker.getTypeOfSymbol.gen(own), yield* checker.getTypeOfSymbol.gen(field)]);
  }
  return parts;
}

/** Whether a value of this type smuggles `any` into what its place expects, however deep it is wrapped. */
function* isLeak(checker: Checker, type: Type, expected: Type, depth = LEAK_DEPTH): Question<boolean> {
  // `unknown` forces a decode, and a place typed `any` or `T` reads nothing: what
  // comes out of it is `any` again and is judged where it is used.
  if (type.id === expected.id || depth === 0) return false;
  if ((expected.flags & (TypeFlags.Unknown | TypeFlags.Any | TypeFlags.TypeParameter)) !== 0) return false;
  if (isAny(type)) return true;
  if ((type.flags & TypeFlags.Object) === 0) return false;
  // The one shape the place expects, without `null` and `undefined`. When it takes several, none can be told.
  const shape = yield* checker.getNonNullableType.gen(expected);
  if (shape.isUnionType() || shape.id === type.id) return false;
  for (const [part, wanted] of yield* partsOf(checker, type, shape)) {
    if (yield* isLeak(checker, part, wanted, depth - 1)) return true;
  }
  return false;
}

function isWrittenOut(expression: Expression): boolean {
  if (ts.isParenthesizedExpression(expression)) return isWrittenOut(expression.expression);
  if (ts.isObjectLiteralExpression(expression) || ts.isArrayLiteralExpression(expression)) return true;
  return ts.isNewExpression(expression) && (expression.arguments ?? []).length === 0;
}

/**
 * Written so that anyone can see what it is: it cannot be an `any`, and what it
 * holds is judged by itself. An object can: `{ ...JSON.parse(text) }` is one.
 */
function isPlainlyTyped(expression: Expression): boolean {
  if (ts.isBinaryExpression(expression)) return COMPARISONS.has(expression.operatorToken.kind);
  return (
    ts.isLiteralExpression(expression) ||
    ts.isTemplateExpression(expression) ||
    ts.isArrowFunction(expression) ||
    ts.isTypeOfExpression(expression) ||
    expression.kind === K.TrueKeyword ||
    expression.kind === K.FalseKeyword ||
    expression.kind === K.NullKeyword
  );
}

/** Its members are read, or it is called: then only its own type counts, not what is around it. */
function isUsedByMember(expression: Expression): boolean {
  const parent = expression.parent;
  return (
    (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) || ts.isCallExpression(parent)) &&
    parent.expression === expression
  );
}

interface Place {
  readonly file: string;
  readonly source: SourceFile;
  readonly node: Expression;
}

/** The expressions of a file whose value goes somewhere. */
function placesIn(file: string, source: SourceFile): Place[] {
  const places: Place[] = [];
  const visit = (node: Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
    // The brackets of `{name}` in JSX are no value; what stands between them is.
    const isJudged = ts.isExpression(node) && !ts.isJsxExpression(node) && !isPlainlyTyped(node);
    if (isJudged && !isNameOnly(node) && !isPassedOn(node) && !isHarmless(node)) places.push({ file, source, node });
    node.forEachChild(visit);
  };
  visit(source);
  return places;
}

/**
 * Every place in the files where an `any` is used as a known type. Files in
 * `filesWithErrors` wait: a type the compiler could not resolve reads as `any`
 * too, and its own error comes first.
 */
export function anyLeaks(
  app: AppProgram,
  files: readonly string[],
  filesWithErrors: ReadonlySet<string>,
): CheckDiagnostic[] {
  const places = files.flatMap((file) => {
    const source = app.sources.get(file);
    return source && !filesWithErrors.has(file) ? placesIn(file, source) : [];
  });
  const types = app.typesAt(places.map((place) => place.node));
  const leaks: Place[] = [];
  const open: { readonly place: Place; readonly type: Type }[] = [];
  for (const [index, place] of places.entries()) {
    const type = types[index];
    if (!type || (type.flags & (TypeFlags.Any | TypeFlags.Object)) === 0) continue;
    // What is written out is judged part by part, and an empty `new Map()` holds nothing to smuggle.
    if (!isUsedByMember(place.node) && !isWrittenOut(place.node)) open.push({ place, type });
    else if (isAny(type)) leaks.push(place);
  }
  const { checker } = app;
  const expected = app.ask(open.map(({ place }) => checker.getContextualType.gen(place.node)));
  const compared = open.flatMap(({ place, type }, index) => {
    const wanted = expected[index];
    // Where nothing is expected, only a bare `any` says that something is wrong.
    if (!wanted && isAny(type)) leaks.push(place);
    return wanted && wanted.id !== type.id ? [{ place, type, wanted }] : [];
  });
  const answers = app.askOnce(
    compared,
    ({ type, wanted }) => `${type.id} ${wanted.id}`,
    ({ type, wanted }) => isLeak(checker, type, wanted),
  );
  for (const [index, { place }] of compared.entries()) if (answers[index]) leaks.push(place);
  return leaks.map(({ file, source, node }) => {
    const position = source.getLineAndCharacterOfPosition(node.getStart(source));
    const { id, message, fixRecipe } = CHECK_RULES.anyLeak;
    return { ruleId: id, file, line: position.line + 1, column: position.character + 1, message, fixRecipe };
  });
}
