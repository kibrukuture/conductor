import * as ts from "typescript/ast";

/** One small change that turns right code into wrong code. */
export interface CodeChange {
  readonly line: number;
  readonly start: number;
  readonly end: number;
  readonly before: string;
  readonly after: string;
}

const K = ts.SyntaxKind;

/** What each sign is turned into: always something that compiles and means something else. */
const OTHER_SIGNS: ReadonlyMap<ts.SyntaxKind, string> = new Map([
  [K.EqualsEqualsEqualsToken, "!=="],
  [K.ExclamationEqualsEqualsToken, "==="],
  [K.LessThanToken, "<="],
  [K.LessThanEqualsToken, "<"],
  [K.GreaterThanToken, ">="],
  [K.GreaterThanEqualsToken, ">"],
  [K.PlusToken, "-"],
  [K.MinusToken, "+"],
  [K.AsteriskToken, "/"],
  [K.SlashToken, "*"],
  [K.AmpersandAmpersandToken, "||"],
  [K.BarBarToken, "&&"],
]);

function isText(node: ts.Expression): boolean {
  return ts.isStringLiteralLikeNode(node) || ts.isTemplateExpression(node);
}

/** The change for one node: where it is, and what stands there afterwards. */
function changeOf(node: ts.Node): { readonly target: ts.Node; readonly after: string } | null {
  if (ts.isBinaryExpression(node)) {
    // Text can be joined and not taken away from each other.
    if (node.operatorToken.kind === K.PlusToken && (isText(node.left) || isText(node.right))) return null;
    const after = OTHER_SIGNS.get(node.operatorToken.kind);
    return after ? { target: node.operatorToken, after } : null;
  }
  if (node.kind === K.TrueKeyword) return { target: node, after: "false" };
  if (node.kind === K.FalseKeyword) return { target: node, after: "true" };
  if (ts.isPrefixUnaryExpression(node) && node.operator === K.ExclamationToken) {
    return { target: node, after: node.operand.getText() };
  }
  if (ts.isNumericLiteral(node) && !ts.isPropertyName(node.parent)) {
    return { target: node, after: node.text === "0" ? "1" : "0" };
  }
  return null;
}

/** Every such change on the given lines, or on all of them. */
export function listCodeChanges(source: ts.SourceFile, lines: ReadonlySet<number> | null): CodeChange[] {
  const { text } = source;
  const changes: CodeChange[] = [];
  const visit = (node: ts.Node): void => {
    // Types are gone when the program runs.
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node)) return;
    const change = changeOf(node);
    if (change) {
      const start = change.target.getStart(source);
      const line = source.getLineAndCharacterOfPosition(start).line + 1;
      if (!lines || lines.has(line)) {
        changes.push({
          line,
          start,
          end: change.target.end,
          before: text.slice(start, change.target.end),
          after: change.after,
        });
      }
    }
    node.forEachChild(visit);
  };
  visit(source);
  return changes;
}
