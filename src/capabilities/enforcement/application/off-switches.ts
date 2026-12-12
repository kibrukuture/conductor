import type { Node } from "typescript-compiler";
import * as ts from "typescript-compiler";
import { CHECK_RULES, type CheckRule } from "#src/capabilities/enforcement/domain/rule-catalog.ts";

/** A rule broken at a place in the text that is not a syntax node. */
export interface TextFinding {
  readonly rule: CheckRule;
  readonly offset: number;
}

/** What a comment line starts with before its text: `//`, `/*`, `*`. */
const COMMENT_PREFIX = /^\s*(?:\/\/+|\/\*+|\*+)?\s*/;

const TS_PATTERN = /^@ts-(?:ignore|expect-error|nocheck)\b/;

/** Comments that switch a tool off, or change how the file is compiled. Text that only mentions one is not a switch. */
const SUPPRESSION_PATTERNS: readonly RegExp[] = [
  /^(?:eslint|oxlint)-(?:disable|enable)\b/,
  /^biome-ignore(?:-all|-start|-end)?\b/,
  /^tslint:(?:disable|enable)\b/,
  /^deno-(?:lint|fmt)-ignore\b/,
  /^(?:prettier|dprint)-ignore\b/,
  /^(?:istanbul|c8|v8)\s+ignore\b/,
  /^node:coverage\s+(?:disable|ignore)\b/,
  /^Stryker\s+disable\b/,
  /^NOSONAR\b/,
  /^noinspection\b/,
  /^cspell:\s*(?:disable|ignore)/i,
  /^jscpd:ignore/,
  /^@jsx(?:ImportSource|Runtime|Frag)?\s/,
];

/** Forms that count only as a whole comment: `/// <reference`, and linter settings, which are read from block comments alone. */
const COMMENT_PATTERNS: readonly RegExp[] = [
  /^\/\/\/\s*<(?:reference|amd-)/,
  /^\/\*\s*(?:eslint|jshint|jslint)\s+["']?[\w@/-]+["']?\s*:/,
  /^\/\*\s*(?:globals?|exported)\s+[\w$]+(?:\s*:\s*\w+)?(?:\s*,\s*[\w$]+(?:\s*:\s*\w+)?)*\s*\*\/$/,
];

/** Any word above; a file with none of them is not read again. */
const COMMENT_HINT =
  /@ts-|lint|jshint|biome-ignore|prettier-ignore|dprint-ignore|deno-|ignore\b|coverage|Stryker|NOSONAR|noinspection|cspell|jscpd|@jsx|\/\*\s*(?:globals?|exported)\s|<(?:reference|amd-)/i;

/**
 * Every comment, read from the parsed file. A token scanner alone loses its
 * place after a template string or a regular expression, and then misses the
 * comments that follow.
 */
function listComments(sourceFile: ts.SourceFile): ts.CommentRange[] {
  const { text } = sourceFile;
  const ranges = new Map<number, ts.CommentRange>();
  const visit = (node: Node): void => {
    const childNodes = node.getChildren(sourceFile);
    if (childNodes.length > 0 && !ts.isJSDoc(node)) {
      for (const child of childNodes) visit(child);
      return;
    }
    // Text between JSX tags is content, even when it looks like a comment.
    if (node.kind === ts.SyntaxKind.JsxText) return;
    const startOffset = node.getStart(sourceFile);
    const nodeRanges = [
      ...(ts.getTrailingCommentRanges(text, node.pos) ?? []),
      ...(ts.getLeadingCommentRanges(text, node.pos) ?? []),
    ];
    for (const range of nodeRanges) if (range.end <= startOffset) ranges.set(range.pos, range);
  };
  visit(sourceFile);
  return [...ranges.values()];
}

/** Comments that switch off a check or change how the file is compiled. */
export function findSuppressions(sourceFile: ts.SourceFile): TextFinding[] {
  if (!COMMENT_HINT.test(sourceFile.text)) return [];
  const findings: TextFinding[] = [];
  for (const range of listComments(sourceFile)) {
    const commentText = sourceFile.text.slice(range.pos, range.end);
    if (COMMENT_PATTERNS.some((pattern) => pattern.test(commentText)))
      findings.push({ rule: CHECK_RULES.suppression, offset: range.pos });
    let lineOffset = range.pos;
    for (const line of commentText.split("\n")) {
      const content = line.replace(COMMENT_PREFIX, "");
      if (TS_PATTERN.test(content)) findings.push({ rule: CHECK_RULES.tsDirective, offset: lineOffset });
      else if (SUPPRESSION_PATTERNS.some((pattern) => pattern.test(content))) {
        findings.push({ rule: CHECK_RULES.suppression, offset: lineOffset });
      }
      lineOffset += line.length + 1;
    }
  }
  return findings;
}

const TEST_SOURCES: ReadonlySet<string> = new Set(["bun:test", "node:test", "vitest", "@jest/globals"]);
const TEST_NAMES: ReadonlySet<string> = new Set(["test", "it", "describe", "suite"]);
const OFF_NAMES: ReadonlySet<string> = new Set([
  "skip",
  "only",
  "todo",
  "failing",
  "fails",
  "skipIf",
  "todoIf",
  "if",
  "runIf",
]);
const OFF_FUNCTION_NAMES: ReadonlySet<string> = new Set(["xit", "xtest", "xdescribe", "fit", "fdescribe"]);
const TEST_HINT = /\b(?:skip|only|todo|failing|fails|skipIf|todoIf|if|runIf|xit|xtest|xdescribe|fit|fdescribe)\b/;

interface FileNames {
  /** Names that stand for a test function: imported ones, under any alias, and the globals. */
  readonly testNames: Set<string>;
  /** `import * as bun from "bun:test"`: names whose members are test functions. */
  readonly moduleNames: Set<string>;
  /** Names the file declares itself, which hide a global of the same name. */
  readonly localNames: Set<string>;
}

function isTestSource(node: Node): boolean {
  return ts.isStringLiteral(node) && TEST_SOURCES.has(node.text);
}

function readNames(sourceFile: ts.SourceFile): FileNames {
  const names: FileNames = { testNames: new Set(), moduleNames: new Set(), localNames: new Set() };
  const visit = (node: Node): void => {
    if (ts.isImportSpecifier(node)) {
      const hasTestName = TEST_NAMES.has((node.propertyName ?? node.name).text);
      const isTestName = hasTestName && isTestSource(node.parent.parent.parent.moduleSpecifier);
      (isTestName ? names.testNames : names.localNames).add(node.name.text);
    } else if (ts.isNamespaceImport(node)) {
      (isTestSource(node.parent.parent.moduleSpecifier) ? names.moduleNames : names.localNames).add(node.name.text);
    } else if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isFunctionDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      names.localNames.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  for (const name of TEST_NAMES) if (!names.localNames.has(name)) names.testNames.add(name);
  return names;
}

/** `test`, `bun.test`, `test.concurrent`, `test.each(rows)`: whether the expression starts at a test function. */
function startsAtTest(node: Node, names: FileNames): boolean {
  if (ts.isIdentifier(node)) return names.testNames.has(node.text);
  if (ts.isPropertyAccessExpression(node)) {
    const isModuleName = ts.isIdentifier(node.expression) && names.moduleNames.has(node.expression.text);
    return isModuleName ? TEST_NAMES.has(node.name.text) : startsAtTest(node.expression, names);
  }
  return ts.isCallExpression(node) && startsAtTest(node.expression, names);
}

/** `{ skip: true }` as an argument of a test call. */
function hasOffOption(callExpression: ts.CallExpression): boolean {
  return callExpression.arguments.some(
    (argument) =>
      ts.isObjectLiteralExpression(argument) &&
      argument.properties.some(
        (property) => property.name && ts.isIdentifier(property.name) && OFF_NAMES.has(property.name.text),
      ),
  );
}

/** `const { skip } = test` */
function takesOffSwitch(declaration: ts.VariableDeclaration): boolean {
  return (
    ts.isObjectBindingPattern(declaration.name) &&
    declaration.name.elements.some((element) => OFF_NAMES.has((element.propertyName ?? element.name).getText()))
  );
}

function isSwitchedOff(node: Node, names: FileNames): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    return OFF_NAMES.has(node.name.text) && startsAtTest(node.expression, names);
  }
  if (ts.isElementAccessExpression(node)) {
    const key = node.argumentExpression;
    return ts.isStringLiteralLike(key) && OFF_NAMES.has(key.text) && startsAtTest(node.expression, names);
  }
  if (ts.isCallExpression(node)) {
    const target = node.expression;
    if (ts.isIdentifier(target) && OFF_FUNCTION_NAMES.has(target.text)) return !names.localNames.has(target.text);
    return startsAtTest(target, names) && hasOffOption(node);
  }
  return (
    ts.isVariableDeclaration(node) &&
    node.initializer !== undefined &&
    startsAtTest(node.initializer, names) &&
    takesOffSwitch(node)
  );
}

/** Tests that are written but do not run, or that stop the others from running. */
export function findSwitchedOffTests(sourceFile: ts.SourceFile): TextFinding[] {
  if (!TEST_HINT.test(sourceFile.text)) return [];
  const names = readNames(sourceFile);
  const findings: TextFinding[] = [];
  const visit = (node: Node): void => {
    if (isSwitchedOff(node, names)) findings.push({ rule: CHECK_RULES.testOff, offset: node.getStart(sourceFile) });
    // `const check = test` makes `check` a test function from here on.
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const { initializer } = node;
      if (!ts.isCallExpression(initializer) && startsAtTest(initializer, names)) names.testNames.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}
