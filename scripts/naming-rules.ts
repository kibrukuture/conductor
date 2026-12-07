import { parse } from "@babel/parser";
import * as t from "@babel/types";

export type Rule = "banned-name" | "unknown-head" | "specificity" | "sibling" | "case" | "filename";

export interface NamingViolation {
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly rule: Rule;
  readonly message: string;
}

/** Words with no witness in any type, guard or operation. */
const BANNED = new Set([
  "data",
  "result",
  "results",
  "payload",
  "response",
  "value",
  "values",
  "item",
  "items",
  "temp",
  "obj",
  "arr",
  "cb",
  "res",
  "val",
  "stuff",
  "thing",
  "info",
]);

/** Heads that come from the glossary in docs/glossary.md. */
const CONCEPT_HEADS = new Set([
  "workspace",
  "policy",
  "session",
  "classification",
  "lease",
  "plan",
  "version",
  "step",
  "criterion",
  "run",
  "attempt",
  "verification",
  "verifier",
  "verdict",
  "check",
  "repair",
  "block",
  "escalation",
  "dispatch",
  "delegation",
  "campaign",
  "request",
  "proposal",
  "task",
  "template",
  "artifact",
  "evidence",
  "baseline",
  "diff",
  "frame",
  "snapshot",
  "video",
  "approval",
  "token",
  "budget",
  "ledger",
  "event",
  "outbox",
  "cursor",
  "memory",
  "index",
  "model",
  "health",
  "compaction",
  "checkpoint",
  "canary",
  "pressure",
  "signal",
  "kill",
  "runtime",
  "connection",
  "reauthorization",
  "audit",
  "migration",
]);

/** Heads that are technical facts rather than domain concepts. */
const TECHNICAL_HEADS = new Set([
  "id",
  "name",
  "names",
  "path",
  "paths",
  "file",
  "files",
  "url",
  "urls",
  "key",
  "keys",
  "count",
  "counts",
  "size",
  "sizes",
  "byte",
  "bytes",
  "ms",
  "second",
  "seconds",
  "minute",
  "minutes",
  "json",
  "text",
  "line",
  "lines",
  "list",
  "map",
  "set",
  "array",
  "tuple",
  "config",
  "options",
  "row",
  "rows",
  "input",
  "inputs",
  "output",
  "outputs",
  "error",
  "errors",
  "reason",
  "reasons",
  "status",
  "state",
  "mode",
  "kind",
  "type",
  "types",
  "source",
  "target",
  "handler",
  "handlers",
  "fn",
  "function",
  "callback",
  "promise",
  "abort",
  "timer",
  "delay",
  "child",
  "parent",
  "host",
  "port",
  "body",
  "headers",
  "worker",
  "pool",
  "queue",
  "cache",
  "store",
  "logger",
  "tracer",
  "metrics",
  "sound",
  "skills",
  "prompt",
  "tape",
  "ticket",
  "scope",
  "stage",
  "phase",
  "level",
  "factor",
  "ratio",
  "share",
  "total",
  "average",
  "rule",
  "rules",
  "section",
  "entry",
  "entries",
  "pair",
  "range",
  "bounds",
  "limit",
  "quota",
  "cap",
  "floor",
  "ceiling",
  "flag",
  "enabled",
  "disabled",
  "now",
  "at",
  "before",
  "after",
  "ok",
  "parsed",
  "seen",
  "existing",
  "candidate",
  "match",
  "root",
  "message",
  "command",
  "role",
  "buffer",
  "auth",
  "integration",
  "summary",
  "adapter",
  "score",
  "decision",
  "expected",
  "passed",
  "blocked",
  "action",
  "provider",
  "backoff",
  "next",
  "base",
  "option",
  "spec",
  "dir",
  "failure",
  "changed",
  "retryable",
  "pending",
  "duration",
  "offset",
  "cursor",
  "position",
  "attempt",
  "retry",
]);

/** Type-name parts that say nothing about the concept. */
const TYPE_NOISE = new Set([
  "row",
  "input",
  "inputs",
  "options",
  "config",
  "result",
  "record",
  "map",
  "set",
  "array",
  "promise",
  "id",
  "json",
  "schema",
  "props",
  "target",
  "view",
  "full",
]);

const ORDINALS = new Set(["first", "second", "third", "fourth", "one", "two", "three", "four"]);

export function tokenize(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

export function headNoun(tokens: readonly string[]): string | null {
  const last = tokens[tokens.length - 1];
  if (!last) return null;
  if (last.endsWith("ies") && last.length > 4) return `${last.slice(0, -3)}y`;
  if (last.endsWith("ses") || last.endsWith("xes") || last.endsWith("zes")) return last.slice(0, -2);
  if (last.endsWith("s") && !last.endsWith("ss") && !last.endsWith("us") && last.length > 3) {
    return last.slice(0, -1);
  }
  return last;
}

export function checkFileName(file: string): NamingViolation | null {
  const base = file.split("/").pop() ?? file;
  if (base === "index.ts" || /^[a-z0-9]+(?:-[a-z0-9]+)*\.ts$/.test(base)) return null;
  return {
    file,
    line: 1,
    name: base,
    rule: "filename",
    message: `${base}: file names are kebab-case (feature.layer.ts)`,
  };
}

function isPascal(name: string): boolean {
  return /^[A-Z][A-Za-z0-9]*$/.test(name);
}

function isCamel(name: string): boolean {
  return /^[a-z][A-Za-z0-9]*$/.test(name);
}

function isUpperSnake(name: string): boolean {
  return /^[A-Z][A-Z0-9_]*$/.test(name);
}

function significantTypeTokens(typeText: string): string[] {
  const base = typeText.replace(/\[\]/g, "").replace(/<.*$/s, "").replace(/^readonly\s+/, "").trim();
  return tokenize(base).filter((token) => !TYPE_NOISE.has(token));
}

function identifierOf(node: t.Node | null | undefined): string | null {
  if (!node) return null;
  if (t.isIdentifier(node)) return node.name;
  return null;
}

function typedAnnotation(identifier: t.Identifier): { text: string; start: number } | null {
  const annotation = identifier.typeAnnotation;
  if (!annotation || annotation.start == null || annotation.end == null) return null;
  return { text: "", start: annotation.start };
}

interface TypedName {
  name: string;
  tokens: string[];
  type: string;
  line: number;
}

export interface LintOptions {
  readonly file?: string;
}

/** Parses one source file and returns every naming violation it contains. */
export function lintSource(sourceText: string, options: LintOptions = {}): NamingViolation[] {
  const file = options.file ?? "source.ts";
  const source = parse(sourceText, {
    sourceType: "module",
    plugins: ["typescript"],
    errorRecovery: true,
  });
  const violations: NamingViolation[] = [];
  const fileNameViolation = checkFileName(file);
  if (fileNameViolation) violations.push(fileNameViolation);
  const typed: TypedName[] = [];

  const report = (line: number, name: string, rule: Rule, message: string) => {
    violations.push({ file, line, name, rule, message });
  };

  const lineOf = (node: t.Node): number => node.loc?.start.line ?? 1;

  const checkCase = (node: t.Node, name: string, kind: "data" | "function" | "type") => {
    if (kind === "type" && !isPascal(name)) {
      report(lineOf(node), name, "case", `${name}: types and classes are PascalCase`);
    }
    if (kind === "function" && !isCamel(name)) {
      report(lineOf(node), name, "case", `${name}: functions and methods are camelCase`);
    }
    if (kind === "data" && !isCamel(name) && !isUpperSnake(name)) {
      report(lineOf(node), name, "case", `${name}: variables and properties are camelCase or UPPER_SNAKE_CASE`);
    }
  };

  const checkDataName = (node: t.Node, name: string, headMembership: boolean) => {
    if (name.length <= 1 || name.startsWith("_")) return;
    const tokens = tokenize(name);
    if (tokens.length === 0) return;
    const banned = tokens.find((token) => BANNED.has(token));
    if (banned) {
      report(lineOf(node), name, "banned-name", `${name}: "${banned}" has no witness (type, guard or operation)`);
      return;
    }
    if (!headMembership) return;
    const head = headNoun(tokens);
    if (head && !CONCEPT_HEADS.has(head) && !TECHNICAL_HEADS.has(head)) {
      report(lineOf(node), name, "unknown-head", `${name}: head "${head}" is not in the glossary vocabulary`);
    }
  };

  const checkFunctionName = (node: t.Node, name: string) => {
    const banned = tokenize(name).find((token) => BANNED.has(token));
    if (banned) {
      report(lineOf(node), name, "banned-name", `${name}: "${banned}" has no witness (type, guard or operation)`);
    }
    checkCase(node, name, "function");
  };

  const recordType = (node: t.Node, identifier: t.Identifier) => {
    const name = identifier.name;
    const annotation = typedAnnotation(identifier);
    if (!annotation) return;
    const end = identifier.typeAnnotation?.end;
    if (end == null) return;
    const text = sourceText.slice(annotation.start, end).replace(/^:\s*/, "").trim();
    if (!text) return;
    if (/^(string|number|boolean|unknown|void|never|any)$/.test(text)) return;
    typed.push({ name, tokens: tokenize(name), type: text, line: lineOf(node) });
    const typeTokens = significantTypeTokens(text);
    const nameTokens = new Set(tokenize(name));
    const missing = typeTokens.filter((token) => !nameTokens.has(token));
    if (typeTokens.length > 0 && missing.length > 0) {
      report(
        lineOf(node),
        name,
        "specificity",
        `${name}: type ${text} has facts the name hides (${missing.join(", ")})`,
      );
    }
  };

  const checkParameter = (node: t.Node) => {
    const identifier = t.isAssignmentPattern(node) ? node.left : node;
    if (!t.isIdentifier(identifier)) return;
    checkDataName(identifier, identifier.name, false);
    checkCase(identifier, identifier.name, "data");
    recordType(identifier, identifier);
  };

  const visit = (node: t.Node) => {
    if (t.isVariableDeclaration(node)) {
      for (const declarator of node.declarations) {
        if (!t.isIdentifier(declarator.id)) continue;
        checkDataName(declarator, declarator.id.name, true);
        checkCase(declarator, declarator.id.name, "data");
        recordType(declarator, declarator.id);
      }
    } else if (t.isFunctionDeclaration(node) || t.isFunctionExpression(node)) {
      if (node.id) checkFunctionName(node, node.id.name);
      for (const parameter of node.params) checkParameter(parameter);
    } else if (t.isArrowFunctionExpression(node)) {
      for (const parameter of node.params) checkParameter(parameter);
    } else if (t.isClassMethod(node) || t.isObjectMethod(node)) {
      const name = t.isIdentifier(node.key) ? node.key.name : null;
      if (name) checkFunctionName(node, name);
      for (const parameter of node.params) checkParameter(parameter);
    } else if (t.isClassProperty(node)) {
      const name = identifierOf(node.key);
      if (name) {
        checkDataName(node, name, true);
        checkCase(node, name, "data");
        if (t.isIdentifier(node.key)) recordType(node.key, node.key);
      }
    } else if (
      t.isTSInterfaceDeclaration(node) ||
      t.isTSTypeAliasDeclaration(node) ||
      t.isClassDeclaration(node) ||
      t.isTSEnumDeclaration(node)
    ) {
      const name = node.id?.name;
      if (name) checkCase(node, name, "type");
    }
  };

  t.traverseFast(source, visit);

  const groups = new Map<string, TypedName[]>();
  for (const item of typed) {
    const group = groups.get(item.type) ?? [];
    group.push(item);
    groups.set(item.type, group);
  }
  for (const [type, items] of groups) {
    if (items.length < 2) continue;
    const byHead = new Map<string, TypedName[]>();
    for (const item of items) {
      const head = headNoun(item.tokens);
      if (!head) continue;
      const list = byHead.get(head) ?? [];
      list.push(item);
      byHead.set(head, list);
    }
    for (const [head, siblings] of byHead) {
      if (siblings.length < 2) continue;
      const ordinalOnly = siblings.every((item) => {
        const modifiers = item.tokens.slice(0, -1);
        return modifiers.length > 0 && modifiers.every((token) => ORDINALS.has(token));
      });
      if (!ordinalOnly) continue;
      for (const item of siblings) {
        report(
          item.line,
          item.name,
          "sibling",
          `${item.name}: siblings share type ${type} and head "${head}"; the ordinal is not a fact`,
        );
      }
    }
  }

  return violations;
}
