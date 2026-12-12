import type { Node } from "typescript-compiler";
import * as ts from "typescript-compiler";

/**
 * Conductor TS is a list of what may be written, not a list of what may not.
 * A construct nobody listed, a new TypeScript feature included, is rejected.
 */
const K = ts.SyntaxKind;

const ALLOWED_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
  // Files, imports and exports.
  K.SourceFile,
  K.EndOfFileToken,
  K.ImportDeclaration,
  K.ImportClause,
  K.NamedImports,
  K.NamespaceImport,
  K.ImportSpecifier,
  K.ImportKeyword,
  K.ExportDeclaration,
  K.NamedExports,
  K.ExportSpecifier,
  K.ExportAssignment,
  K.ExportKeyword,
  K.DefaultKeyword,
  // Names and literals.
  K.Identifier,
  K.QualifiedName,
  K.ComputedPropertyName,
  K.StringLiteral,
  K.NumericLiteral,
  K.BigIntLiteral,
  K.RegularExpressionLiteral,
  K.NoSubstitutionTemplateLiteral,
  K.TemplateExpression,
  K.TemplateSpan,
  K.TemplateHead,
  K.TemplateMiddle,
  K.TemplateTail,
  K.TrueKeyword,
  K.FalseKeyword,
  K.NullKeyword,
  // Declarations.
  K.VariableStatement,
  K.VariableDeclarationList,
  K.VariableDeclaration,
  K.FunctionDeclaration,
  K.Parameter,
  K.TypeAliasDeclaration,
  K.InterfaceDeclaration,
  K.TypeParameter,
  K.ObjectBindingPattern,
  K.ArrayBindingPattern,
  K.BindingElement,
  K.OmittedExpression,
  K.AsyncKeyword,
  K.ReadonlyKeyword,
  K.ConstKeyword,
  // The declare rule reports it.
  K.DeclareKeyword,
  // Classes.
  K.ClassDeclaration,
  K.HeritageClause,
  K.ExpressionWithTypeArguments,
  K.Constructor,
  K.MethodDeclaration,
  K.PropertyDeclaration,
  K.PublicKeyword,
  K.PrivateKeyword,
  K.OverrideKeyword,
  K.AbstractKeyword,
  K.ThisKeyword,
  K.SuperKeyword,
  // Statements.
  K.Block,
  K.ExpressionStatement,
  K.IfStatement,
  K.ForStatement,
  K.ForOfStatement,
  K.WhileStatement,
  K.SwitchStatement,
  K.CaseBlock,
  K.CaseClause,
  K.DefaultClause,
  K.BreakStatement,
  K.ContinueStatement,
  K.ReturnStatement,
  K.ThrowStatement,
  K.TryStatement,
  K.CatchClause,
  // Expressions.
  K.ArrayLiteralExpression,
  K.ObjectLiteralExpression,
  K.PropertyAssignment,
  K.ShorthandPropertyAssignment,
  K.SpreadAssignment,
  K.SpreadElement,
  K.PropertyAccessExpression,
  K.ElementAccessExpression,
  K.CallExpression,
  K.NewExpression,
  K.TaggedTemplateExpression,
  K.ParenthesizedExpression,
  K.ArrowFunction,
  K.EqualsGreaterThanToken,
  K.TypeOfExpression,
  K.VoidExpression,
  K.AwaitExpression,
  K.AwaitKeyword,
  K.YieldExpression,
  K.PrefixUnaryExpression,
  K.PostfixUnaryExpression,
  K.BinaryExpression,
  K.ConditionalExpression,
  K.AsExpression,
  K.SatisfiesExpression,
  K.MetaProperty,
  K.DotDotDotToken,
  K.QuestionToken,
  // `let a!: T`: the non-null rule reports it on the declaration.
  K.ExclamationToken,
  K.QuestionDotToken,
  K.ColonToken,
  // Operators.
  K.AsteriskToken,
  K.AsteriskAsteriskToken,
  K.SlashToken,
  K.PercentToken,
  K.PlusToken,
  K.MinusToken,
  K.EqualsEqualsEqualsToken,
  K.ExclamationEqualsEqualsToken,
  K.LessThanToken,
  K.LessThanEqualsToken,
  K.GreaterThanToken,
  K.GreaterThanEqualsToken,
  K.AmpersandAmpersandToken,
  K.BarBarToken,
  K.QuestionQuestionToken,
  K.InKeyword,
  K.InstanceOfKeyword,
  K.AmpersandToken,
  K.BarToken,
  K.CaretToken,
  K.LessThanLessThanToken,
  K.GreaterThanGreaterThanToken,
  K.GreaterThanGreaterThanGreaterThanToken,
  K.EqualsToken,
  K.PlusEqualsToken,
  K.MinusEqualsToken,
  K.AsteriskEqualsToken,
  K.AsteriskAsteriskEqualsToken,
  K.SlashEqualsToken,
  K.PercentEqualsToken,
  K.AmpersandEqualsToken,
  K.BarEqualsToken,
  K.CaretEqualsToken,
  K.LessThanLessThanEqualsToken,
  K.GreaterThanGreaterThanEqualsToken,
  K.GreaterThanGreaterThanGreaterThanEqualsToken,
  K.QuestionQuestionEqualsToken,
  K.BarBarEqualsToken,
  K.AmpersandAmpersandEqualsToken,
  // Types.
  K.StringKeyword,
  K.NumberKeyword,
  K.BooleanKeyword,
  K.BigIntKeyword,
  K.SymbolKeyword,
  K.UndefinedKeyword,
  K.UnknownKeyword,
  K.NeverKeyword,
  K.VoidKeyword,
  K.ObjectKeyword,
  K.TypeReference,
  K.TypeLiteral,
  K.PropertySignature,
  K.MethodSignature,
  K.IndexSignature,
  K.FunctionType,
  K.ArrayType,
  K.TupleType,
  K.NamedTupleMember,
  K.OptionalType,
  K.RestType,
  K.UnionType,
  K.IntersectionType,
  K.LiteralType,
  K.TemplateLiteralType,
  K.TemplateLiteralTypeSpan,
  K.ParenthesizedType,
  K.TypeOperator,
  K.TypeQuery,
  K.IndexedAccessType,
  K.MappedType,
  K.ConditionalType,
  K.InferType,
  K.TypePredicate,
  K.AssertsKeyword,
  // JSX.
  K.JsxElement,
  K.JsxSelfClosingElement,
  K.JsxOpeningElement,
  K.JsxClosingElement,
  K.JsxFragment,
  K.JsxOpeningFragment,
  K.JsxClosingFragment,
  K.JsxAttributes,
  K.JsxAttribute,
  K.JsxSpreadAttribute,
  K.JsxExpression,
  K.JsxText,
]);

export interface RejectedSyntax {
  readonly label: string;
  readonly fixRecipe: string;
}

/** The rejected constructs worth naming. Anything else unlisted is rejected with the general advice. */
export const REJECTED_KINDS: ReadonlyMap<ts.SyntaxKind | string, RejectedSyntax> = new Map<
  ts.SyntaxKind | string,
  RejectedSyntax
>([
  [
    K.EnumDeclaration,
    {
      label: "`enum`",
      fixRecipe:
        'Use a union of string literals (`type Status = "open" | "closed"`), with an `as const` array for a list.',
    },
  ],
  [
    K.ModuleDeclaration,
    {
      label: "`namespace`, `declare module`, `declare global`",
      fixRecipe: "Use a module file with named exports, and decode untyped outside data.",
    },
  ],
  ["var", { label: "`var`", fixRecipe: "Use `const`, or `let` when it is reassigned." }],
  [
    "using",
    {
      label: "`using`",
      fixRecipe: "Use `const` and release the resource in a `finally` block.",
    },
  ],
  [K.ForInStatement, { label: "`for...in`", fixRecipe: "Use `for (const [key, entry] of Object.entries(record))`." }],
  [K.DoStatement, { label: "`do...while`", fixRecipe: "Use a `while` loop." }],
  [K.LabeledStatement, { label: "a label", fixRecipe: "Move the inner loop into a function and return from it." }],
  [K.WithStatement, { label: "`with`", fixRecipe: "Name the object on each access." }],
  [K.DebuggerStatement, { label: "`debugger`", fixRecipe: "Delete it." }],
  [K.EmptyStatement, { label: "an empty statement `;`", fixRecipe: "Delete the extra semicolon." }],
  [K.Decorator, { label: "a decorator", fixRecipe: "Call a plain function instead." }],
  [
    K.GetAccessor,
    {
      label: "a getter",
      fixRecipe: "Use a method. A getter looks like a fixed value, but can answer differently each time it is read.",
    },
  ],
  [
    "export-star",
    {
      label: "`export *`",
      fixRecipe: "Export each name by itself. Two files that export the same name silently drop it.",
    },
  ],
  [K.SetAccessor, { label: "a setter", fixRecipe: "Use a method whose name says what it changes." }],
  [K.StaticKeyword, { label: "`static`", fixRecipe: "Use a function or constant of the module." }],
  [K.ProtectedKeyword, { label: "`protected`", fixRecipe: "Use `private`, or pass the function in." }],
  [K.PrivateIdentifier, { label: "a `#private` name", fixRecipe: "Use the `private` keyword." }],
  [K.ClassExpression, { label: "a class expression", fixRecipe: "Use a named class declaration." }],
  [
    K.FunctionExpression,
    { label: "a `function` expression", fixRecipe: "Use an arrow function or a function declaration." },
  ],
  [K.EqualsEqualsToken, { label: "`==`", fixRecipe: "Use `===`; compare with null and undefined separately." }],
  [K.ExclamationEqualsToken, { label: "`!=`", fixRecipe: "Use `!==`; compare with null and undefined separately." }],
  [K.CommaToken, { label: "the comma operator", fixRecipe: "Write separate statements." }],
  [K.DeleteExpression, { label: "`delete`", fixRecipe: "Build a new object without the property, or use a Map." }],
  [K.ImportEqualsDeclaration, { label: "`import name = require()`", fixRecipe: "Use a named import." }],
  ["export-equals", { label: "`export =`", fixRecipe: "Use named exports." }],
  [
    K.NamespaceExport,
    {
      label: "`export * as name`",
      fixRecipe: "Export each name by itself.",
    },
  ],
  [
    K.ImportType,
    { label: "an inline `import()` type", fixRecipe: "Use `import type { Name } from` at the top of the file." },
  ],
  [K.ThisType, { label: "the `this` type", fixRecipe: "Write the type's name." }],
  ["new-target", { label: "`new.target`", fixRecipe: "Pass what the code needs as a parameter." }],
]);

/** The name a construct is listed under when its syntax kind alone does not tell. */
function specialName(node: Node): string | null {
  if (ts.isVariableDeclarationList(node)) {
    if ((node.flags & ts.NodeFlags.BlockScoped) === 0) return "var";
    return (node.flags & ts.NodeFlags.Using) === 0 ? null : "using";
  }
  if (ts.isExportDeclaration(node) && !node.exportClause) return "export-star";
  if (ts.isExportAssignment(node) && node.isExportEquals) return "export-equals";
  if (ts.isMetaProperty(node) && node.keywordToken === K.NewKeyword) return "new-target";
  return null;
}

/** Whether the construct itself is on the list; its parts are asked about one by one. */
export function isAllowedSyntax(node: Node): boolean {
  return ALLOWED_KINDS.has(node.kind) && specialName(node) === null;
}

/** The syntax kind's own name; the compiler also files some kinds under First/Last markers. */
function kindName(kind: ts.SyntaxKind): string {
  const names = Object.entries(ts.SyntaxKind)
    .filter(([, code]) => code === kind)
    .map(([name]) => name);
  return names.find((name) => !/^(?:First|Last)/.test(name)) ?? names[0] ?? String(kind);
}

/** What the finding says about a rejected construct. */
export function syntaxReplacement(node: Node): { message: string; fixRecipe?: string } {
  const entry = REJECTED_KINDS.get(specialName(node) ?? node.kind);
  if (!entry) return { message: `${kindName(node.kind)} is not part of Conductor TS` };
  return { message: `${entry.label} is not part of Conductor TS`, fixRecipe: entry.fixRecipe };
}
