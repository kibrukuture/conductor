import type { Node, SourceFile } from "typescript/ast";
import * as ts from "typescript/ast";
import type { Compiler } from "#src/capabilities/enforcement/application/compiler.ts";

/**
 * A piece of code with gaps. `$NAME` stands for one piece of code, and for the
 * same piece wherever the name comes again; `$$$` stands for any number of
 * arguments, fields or statements. Layout and comments never matter.
 */
export interface CodePattern {
  matches(node: Node): boolean;
}

const GAP = /^\$[A-Z][A-Z0-9_]*$/;
const MANY = "$$$";
/** Patterns and examples are read as code that may hold JSX. */
const PATTERN_FILE = "pattern.tsx";

function childrenOf(node: Node): Node[] {
  const children: Node[] = [];
  node.forEachChild((child) => {
    // The end of the file is a mark of the parser's, not code.
    if (child.kind !== ts.SyntaxKind.EndOfFile) children.push(child);
  });
  return children;
}

function isGap(node: Node, text: string | RegExp): boolean {
  const inner = ts.isExpressionStatement(node) ? node.expression : node;
  if (!ts.isIdentifier(inner)) return false;
  return typeof text === "string" ? inner.text === text : text.test(inner.text);
}

function gapName(node: Node): string {
  return (ts.isExpressionStatement(node) ? node.expression : node).getText();
}

/** Words and signs that carry their meaning in their text, not in what is below them. */
function hasSameText(pattern: Node, node: Node): boolean {
  if (ts.isIdentifier(pattern) && ts.isIdentifier(node)) return pattern.text === node.text;
  if (ts.isLiteralExpression(pattern) && ts.isLiteralExpression(node)) return pattern.text === node.text;
  if (ts.isPrefixUnaryExpression(pattern) && ts.isPrefixUnaryExpression(node)) {
    return pattern.operator === node.operator;
  }
  if (ts.isPostfixUnaryExpression(pattern) && ts.isPostfixUnaryExpression(node)) {
    return pattern.operator === node.operator;
  }
  return ts.isJsxText(pattern) && ts.isJsxText(node) ? pattern.text.trim() === node.text.trim() : true;
}

function matchLists(patterns: readonly Node[], nodes: readonly Node[], gaps: Map<string, string>): boolean {
  const [pattern, ...restPatterns] = patterns;
  if (!pattern) return nodes.length === 0;
  if (isGap(pattern, MANY)) {
    for (let count = 0; count <= nodes.length; count += 1) {
      const attempt = new Map(gaps);
      if (!matchLists(restPatterns, nodes.slice(count), attempt)) continue;
      for (const [name, text] of attempt) gaps.set(name, text);
      return true;
    }
    return false;
  }
  const [node, ...restNodes] = nodes;
  return node !== undefined && matchNode(pattern, node, gaps) && matchLists(restPatterns, restNodes, gaps);
}

function matchNode(pattern: Node, node: Node, gaps: Map<string, string>): boolean {
  if (isGap(pattern, GAP)) {
    const text = node.getText().replace(/\s+/g, " ");
    const known = gaps.get(gapName(pattern));
    gaps.set(gapName(pattern), known ?? text);
    return known === undefined || known === text;
  }
  if (pattern.kind !== node.kind || !hasSameText(pattern, node)) return false;
  const isLoop = ts.isVariableDeclarationList(pattern) && ts.isVariableDeclarationList(node);
  if (isLoop && (pattern.flags & ts.NodeFlags.BlockScoped) !== (node.flags & ts.NodeFlags.BlockScoped)) return false;
  return matchLists(childrenOf(pattern), childrenOf(node), gaps);
}

/** Reads a pattern, or says why it is none. */
export function readCodePattern(compiler: Compiler, text: string): CodePattern | { readonly problem: string } {
  const source = compiler.parse(PATTERN_FILE, text);
  const [statement, ...rest] = source.statements;
  if (!statement || rest.length > 0) return { problem: `the pattern has to be one expression or statement: ${text}` };
  const pattern = ts.isExpressionStatement(statement) ? statement.expression : statement;
  if (isGap(pattern, GAP) || isGap(pattern, MANY))
    return { problem: "a pattern that is only a gap matches everything" };
  const [broken] = compiler.syntaxErrors(PATTERN_FILE, text);
  if (broken) return { problem: `the pattern is no TypeScript: ${broken}` };
  return { matches: (node) => matchNode(pattern, node, new Map()) };
}

/** Every place in a file where the pattern stands. */
export function placesOf(pattern: CodePattern, source: SourceFile): Node[] {
  const places: Node[] = [];
  const visit = (node: Node): void => {
    if (pattern.matches(node)) places.push(node);
    node.forEachChild(visit);
  };
  visit(source);
  return places;
}

export function parseExample(compiler: Compiler, text: string): SourceFile {
  return compiler.parse(PATTERN_FILE, text);
}
