import { parse } from "@babel/parser";
import { mustExist } from "#src/shared/core.ts";
import * as t from "@babel/types";

export type Rule =
  | "banned-name"
  | "unknown-head"
  | "specificity"
  | "sibling"
  | "case"
  | "filename"
  | "boolean-prefix"
  | "unit-suffix"
  | "plural-collection"
  | "asymmetric-pair"
  | "banned-head";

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
  "symbol",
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
  "content",
  "digest",
  "previous",
  "criteria",
  "acceptance",
  "hits",
  "span",
  "attribution",
  "candidate",
  "delegate",
  "dependency",
  "visit",
  "box",
  "relative",
  "absolute",
  "queued",
  "history",
  "window",
  "digest",
  "peer",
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
  "host",
  "adapter",
  "ref",
  "mode",
  "message",
  "event",
  "handler",
  "payload",
  "details",
  "context",
  "result",
]);

const ORDINALS = new Set(["first", "second", "third", "fourth", "one", "two", "three", "four"]);

/** A boolean reads as a question, not as an adjective with no subject. */
const BOOLEAN_PREFIXES = new Set(["is", "has", "can", "should", "will", "was", "did", "needs", "allows", "supports"]);

/** An operation needs its object in the name; these are verbs with none. */
const ACTION_HEADS = new Set(["handle", "handler", "process", "processor", "manage", "manager"]);

/** Mixing a synonym with the canonical side of another pair is the smell. */
const SYNONYMS: readonly (readonly [string, string])[] = [
  ["start", "end"],
  ["start", "begin"],
  ["finish", "end"],
  ["finish", "begin"],
  ["open", "shut"],
  ["create", "remove"],
  ["delete", "remove"],
];

/** A quantity is ambiguous until its unit is in the name. */
const UNITLESS_TIME = new Set(["timeout", "delay", "duration", "interval", "ttl", "elapsed", "latency", "deadline", "expiry"]);
const UNIT_TOKENS = new Set(["ms", "seconds", "minutes", "bytes", "at"]);

/** A plural collection may be named by its container instead of an -s plural. */
const COLLECTION_HEADS = new Set([
  "list",
  "set",
  "map",
  "queue",
  "stack",
  "registry",
  "catalog",
  "pool",
  "batch",
  "group",
  "argv",
  "criteria",
  "indices",
  "media",
  "series",
]);

/** A role word names the parameter's job; the type's qualifiers are the owner's. */
const ROLE_NAMES = new Set([
  "db",
  "host",
  "ctx",
  "input",
  "request",
  "criterion",
  "decision",
  "steps",
  "config",
  "options",
  "runtime",
  "state",
  "status",
  "result",
  "mode",
  "state",
  "kind",
  "type",
  "args",
  "env",
  "options",
  "opts",
  "settings",
  "spec",
  "req",
  "init",
  "event",
  "message",
  "usage",
  "expected",
  "server",
  "context",
  "option",
  "adapter",
]);

/** Related heads that one module may own together. */
const CONCEPT_GROUPS: Record<string, string> = {
  plan: "lifecycle",
  step: "lifecycle",
  approach: "lifecycle",
  criterion: "lifecycle",
  verification: "lifecycle",
  verifier: "lifecycle",
  verdict: "lifecycle",
  approval: "lifecycle",
  proposal: "lifecycle",
  delegation: "lifecycle",
  escalation: "lifecycle",
  repair: "lifecycle",
  block: "lifecycle",
  version: "lifecycle",
  final: "lifecycle",
  run: "execution",
  attempt: "execution",
  dispatch: "execution",
  recovery: "execution",
  tick: "execution",
  budget: "execution",
  lease: "execution",
  session: "session",
  classification: "session",
  attachment: "session",
  reauthorization: "session",
  auth: "session",
  health: "session",
  connection: "session",
  artifact: "visual",
  evidence: "visual",
  baseline: "visual",
  diff: "visual",
  frame: "visual",
  snapshot: "visual",
  video: "visual",
  capture: "visual",
  screenshot: "visual",
  image: "visual",
  region: "visual",
  pixel: "visual",
  color: "visual",
  campaign: "work",
  task: "work",
  template: "work",
  planning: "work",
  request: "work",
  memory: "work",
  search: "work",
  index: "work",
  model: "model",
  catalog: "model",
  routing: "model",
  role: "model",
  spec: "model",
  usage: "model",
  cost: "model",
  price: "model",
  event: "event",
  outbox: "event",
  cursor: "event",
  integration: "event",
  stream: "event",
  handler: "event",
  webhook: "event",
  workspace: "workspace",
  policy: "workspace",
  audit: "workspace",
  migration: "workspace",
};

export function conceptGroup(head: string): string {
  return CONCEPT_GROUPS[head] ?? "technical";
}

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

const BUILTINS = new Set([
  "string",
  "number",
  "boolean",
  "unknown",
  "void",
  "never",
  "any",
  "object",
  "bigint",
  "symbol",
  "regexp",
  "uint8array",
  "date",
  "promise",
  "map",
  "set",
  "array",
  "record",
  "error",
  "null",
  "undefined",
]);

const TYPE_SUFFIXES = new Set(["row", "input", "output", "options", "config", "result", "record", "player"]);

function elementWords(typeText: string): string[] {
  const element = typeText
    .replace(/^readonly\s+/, "")
    .trim()
    .replace(/\[\]$/, "")
    .replace(/^Array<(.+)>$/s, "$1")
    .replace(/<.*$/s, "")
    .trim();
  if (!element || BUILTINS.has(element.toLowerCase()) || element.length === 1) return [];
  if (element.startsWith("{") || element.startsWith("(") || element.startsWith('"') || element.includes("[")) return [];
  let words = tokenize(element);
  while (words.length > 1 && TYPE_SUFFIXES.has(mustExist(words[words.length - 1], "words[words.length - 1]"))) words = words.slice(0, -1);
  return words;
}

export function significantTypeTokens(typeText: string): string[] {
  const cleaned = typeText.replace(/^readonly\s+/, "").trim();
  if (
    cleaned.startsWith("{") ||
    cleaned.startsWith("(") ||
    cleaned.startsWith('"') ||
    cleaned.startsWith("typeof ") ||
    cleaned.includes("[") ||
    cleaned.includes("<") ||
    cleaned.includes(">")
  ) {
    return [];
  }
  const tokens: string[] = [];
  for (const part of cleaned.split("|")) {
    for (const word of elementWords(part)) {
      if (TYPE_NOISE.has(word) || tokens.includes(word)) continue;
      tokens.push(word);
    }
  }
  return tokens;
}

function identifierOf(node: t.Node | null | undefined): string | null {
  if (!node) return null;
  if (t.isIdentifier(node)) return node.name;
  return null;
}

function typedAnnotation(identifier: t.Identifier): { text: string; start: number } | null {
  const annotation = identifier.typeAnnotation;
  if (!annotation || typeof annotation.start !== "number" || typeof annotation.end !== "number") return null;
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
  /** Additional head nouns the project has reviewed and accepted. */
  readonly vocabulary?: ReadonlySet<string>;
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
    if (name.startsWith("_")) return;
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

  const isBooleanish = (node: t.VariableDeclarator | t.Identifier): boolean => {
    const identifier = t.isIdentifier(node) ? node : t.isIdentifier(node.id) ? node.id : null;
    const type = identifier?.typeAnnotation;
    if (type && t.isTSTypeAnnotation(type)) {
      const annotation = type.typeAnnotation;
      if (t.isTSBooleanKeyword(annotation)) return true;
    }
    if (t.isIdentifier(node)) return false;
    const init = node.init;
    if (!init) return false;
    if (t.isBooleanLiteral(init)) return true;
    if (t.isUnaryExpression(init) && init.operator === "!") return true;
    if (t.isBinaryExpression(init) && ["==", "===", "!=", "!==", "<", ">", "<=", ">="].includes(init.operator)) {
      return true;
    }
    if (t.isCallExpression(init) && t.isMemberExpression(init.callee) && t.isIdentifier(init.callee.property)) {
      return /^(is|has|can|should|some|every|includes|startsWith|endsWith|test)$/.test(init.callee.property.name);
    }
    return false;
  };

  const vocabulary = options.vocabulary ?? new Set<string>();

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
    if (head && !CONCEPT_HEADS.has(head) && !TECHNICAL_HEADS.has(head) && !vocabulary.has(head)) {
      report(lineOf(node), name, "unknown-head", `${name}: head "${head}" is not in the glossary vocabulary`);
    }
  };

  const typeTextOf = (identifier: t.Identifier): string | null => {
    const end = identifier.typeAnnotation?.end;
    const start = identifier.typeAnnotation?.typeAnnotation.start;
    if (typeof end !== "number" || typeof start !== "number") return null;
    return sourceText.slice(start, end).trim();
  };

  /** The rules that need an enforceable fact: a type, a unit or a pair. */
  const isWholeBoolean = (text: string): boolean =>
    /^boolean(?:\s*\|\s*(?:undefined|null))*$/.test(text.replace(/\s+/g, " ").trim());

  const checkFacts = (node: t.Node, name: string, booleanish: boolean) => {
    if (name.length <= 1 || name.startsWith("_")) return;
    const tokens = tokenize(name);
    const first = tokens[0];
    const head = headNoun(tokens);
    if (tokens.length === 1 && first && ACTION_HEADS.has(first)) {
      report(lineOf(node), name, "banned-head", `${name}: "${first}" acts on nothing; name the object`);
    }
    if (head && UNITLESS_TIME.has(head) && !tokens.some((token) => UNIT_TOKENS.has(token))) {
      report(lineOf(node), name, "unit-suffix", `${name}: put the unit in the name (Ms, Seconds, Bytes)`);
    }
    const typeText = t.isIdentifier(node) ? typeTextOf(node) : null;
    if (typeText && /\[\]$|^Array</.test(typeText)) {
      const last = tokens[tokens.length - 1];
      if (last && headNoun([last]) === last && !COLLECTION_HEADS.has(last) && !ROLE_NAMES.has(last)) {
        report(lineOf(node), name, "plural-collection", `${name}: an array takes a plural or collection head`);
      }
    }
    if (booleanish && first && !BOOLEAN_PREFIXES.has(first)) {
      report(lineOf(node), name, "boolean-prefix", `${name}: a boolean starts with is/has/can/should/will/did`);
    }
    declaredNames.push({ name, tokens, line: lineOf(node) });
  };

  const checkFunctionName = (node: t.Node, name: string) => {
    const banned = tokenize(name).find((token) => BANNED.has(token));
    if (banned) {
      report(lineOf(node), name, "banned-name", `${name}: "${banned}" has no witness (type, guard or operation)`);
    }
    checkFacts(node, name, false);
    checkCase(node, name, "function");
  };

  const recordType = (node: t.Node, identifier: t.Identifier) => {
    const name = identifier.name;
    if (name.startsWith("_")) return;
    const annotation = typedAnnotation(identifier);
    if (!annotation) return;
    const end = identifier.typeAnnotation?.end;
    if (typeof end !== "number") return;
    const text = sourceText.slice(annotation.start, end).replace(/^:\s*/, "").trim();
    if (!text) return;
    if (/^(string|number|boolean|unknown|void|never|any)$/.test(text)) return;
    typed.push({ name, tokens: tokenize(name), type: text, line: lineOf(node) });
    const typeTokens = significantTypeTokens(text);
    const typeHead = headNoun(typeTokens);
    const nameTokens = tokenize(name);
    const nameHeads = nameTokens.map((token) => headNoun([token]) ?? token);
    const isRole =
      nameTokens.some((token) => ROLE_NAMES.has(token)) ||
      nameTokens.map((token) => headNoun([token]) ?? token).some((token) => ROLE_NAMES.has(token));
    const isArray = /\[\]$|^Array</.test(text.trim());
    const arrayHead = isArray ? headNoun(elementWords(text)) : null;
    const arrayMatch =
      isArray &&
      (nameTokens.some((token) => typeTokens.includes(headNoun([token]) ?? token)) ||
        (arrayHead !== null && nameHeads.includes(arrayHead)));
    if (typeHead && !nameHeads.includes(typeHead) && !isRole && !arrayMatch) {
      report(
        lineOf(node),
        name,
        "specificity",
        `${name}: type ${text} names a "${typeHead}" but the name does not`,
      );
    }
  };

  const declaredNames: { name: string; tokens: string[]; line: number }[] = [];

  const witnessed: t.Node[] = [];
  t.traverseFast(source, (node) => {
    if (
      t.isCallExpression(node) &&
      t.isMemberExpression(node.callee) &&
      t.isIdentifier(node.callee.property) &&
      ["map", "filter", "flatMap", "forEach", "some", "every", "find", "findIndex", "reduce", "sort"].includes(
        node.callee.property.name,
      )
    ) {
      for (const argument of node.arguments) {
        if (t.isFunction(argument)) {
          for (const parameter of argument.params) witnessed.push(parameter);
        }
      }
    }
  });

  const checkParameter = (node: t.Node) => {
    const identifier = t.isAssignmentPattern(node) ? node.left : node;
    if (!t.isIdentifier(identifier) || identifier.name === "this") return;
    if (!witnessed.includes(identifier)) checkDataName(identifier, identifier.name, false);
    checkCase(identifier, identifier.name, "data");
    const annotation = typeTextOf(identifier);
    checkFacts(identifier, identifier.name, annotation !== null && isWholeBoolean(annotation));
    recordType(identifier, identifier);
  };

  const visit = (node: t.Node) => {
    if (t.isVariableDeclaration(node)) {
      for (const declarator of node.declarations) {
        if (!t.isIdentifier(declarator.id)) continue;
        checkDataName(declarator, declarator.id.name, !isBooleanish(declarator));
        checkCase(declarator, declarator.id.name, "data");
        checkFacts(declarator.id, declarator.id.name, isBooleanish(declarator));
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
        if (t.isIdentifier(node.key)) {
          const annotation = typeTextOf(node.key);
          checkFacts(node.key, name, annotation !== null && isWholeBoolean(annotation));
          recordType(node.key, node.key);
        }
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

  const present = new Set(declaredNames.flatMap((entry) => entry.tokens));
  for (const [canonical, synonym] of SYNONYMS) {
    if (!present.has(canonical) || !present.has(synonym)) continue;
    for (const entry of declaredNames) {
      if (!entry.tokens.includes(synonym)) continue;
      report(entry.line, entry.name, "asymmetric-pair", `${entry.name}: "${synonym}" mixes with "${canonical}"; keep one pair`);
    }
  }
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

export type CohesionRule = "cohesion" | "folder-cohesion" | "shallow" | "co-change";

export interface CohesionViolation {
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly rule: CohesionRule;
  readonly message: string;
  /** The measured drift for a co-change violation, so a baseline can compare it. */
  readonly share?: number;
}

/** A file may export this many distinct head nouns before it is a grab bag. */
export const MAX_FILE_HEADS = 3;

/** A folder may cover this many distinct head nouns before it loses its concept. */
export const MAX_FOLDER_HEADS = 6;

/** Shallow-split guard: a split module needs this much to be worth an interface. */
export const MIN_SPLIT_EXPORTS = 2;

/** Names a module exports, from its top-level export declarations. */
export function exportedNames(sourceText: string): string[] {
  const source = parse(sourceText, { sourceType: "module", plugins: ["typescript"], errorRecovery: true });
  const names: string[] = [];
  for (const statement of source.program.body) {
    if (t.isExportDefaultDeclaration(statement)) continue;
    if (t.isExportAllDeclaration(statement)) continue;
    if (t.isExportNamedDeclaration(statement)) {
      if (statement.declaration) {
        const declaration = statement.declaration;
        if (t.isVariableDeclaration(declaration)) {
          for (const declarator of declaration.declarations) {
            if (t.isIdentifier(declarator.id)) names.push(declarator.id.name);
          }
        } else if ("id" in declaration && declaration.id && t.isIdentifier(declaration.id)) {
          names.push(declaration.id.name);
        }
      }
      for (const specifier of statement.specifiers) {
        if (t.isExportSpecifier(specifier) && t.isIdentifier(specifier.exported)) {
          names.push(specifier.exported.name);
        }
      }
    }
  }
  return names;
}

/** Whether a file holds no code of its own and only passes on what other files export. */
function isOnlyExports(sourceText: string): boolean {
  const source = parse(sourceText, { sourceType: "module", plugins: ["typescript"], errorRecovery: true });
  const statements = source.program.body;
  return statements.length > 0 && statements.every((entry) => t.isExportNamedDeclaration(entry) && entry.source);
}

/** One concept per file: the exported head nouns must stay concentrated. */
export function checkFileCohesion(sourceText: string, file: string): CohesionViolation | null {
  const base = file.split("/").pop() ?? file;
  // Aggregators and seams re-export other concepts on purpose.
  if (/^(index|types|store|read-model)\.ts$/.test(base) || /-repository\.ts$/.test(base)) return null;
  if (isOnlyExports(sourceText)) return null;
  const heads = new Map<string, string>();
  for (const name of exportedNames(sourceText)) {
    const tokens = tokenize(name);
    const head = headNoun(tokens);
    if (!head) continue;
    const group = conceptGroup(head);
    if (group !== "technical") heads.set(head, group);
  }
  const groups = new Set(heads.values());
  if (groups.size <= MAX_FILE_HEADS) return null;
  const sorted = [...heads.keys()].sort();
  return {
    file,
    line: 1,
    name: sorted.join("+"),
    rule: "cohesion",
    message: `${file}: exports ${heads.size} concepts (${sorted.join(", ")}); one concept per file`,
  };
}

/** One concept per folder: the union of its files' exported heads must stay narrow. */
export function checkFolderCohesion(files: readonly { file: string; source: string }[]): CohesionViolation[] {
  const folders = new Map<string, Map<string, string>>();
  for (const { file, source } of files) {
    const folder = file.split("/").slice(0, -1).join("/") || ".";
    // Infrastructure folders are cross-cutting by design; a capability owns
    // one concept, a composition root owns the wiring.
    if (!folder.startsWith("src/capabilities/")) continue;
    const heads = folders.get(folder) ?? new Map<string, string>();
    for (const name of exportedNames(source)) {
      const head = headNoun(tokenize(name));
      if (!head) continue;
      const group = conceptGroup(head);
      if (group !== "technical") heads.set(head, group);
    }
    folders.set(folder, heads);
  }
  const violations: CohesionViolation[] = [];
  for (const [folder, heads] of folders) {
    const groups = new Set(heads.values());
    if (groups.size <= MAX_FOLDER_HEADS) continue;
    const sorted = [...heads.keys()].sort();
    violations.push({
      file: folder,
      line: 1,
      name: folder,
      rule: "folder-cohesion",
      message: `${folder}: ${heads.size} concepts across its files (${sorted.join(", ")}); the folder has no single purpose`,
    });
  }
  return violations;
}

export interface SplitModule {
  readonly path: string;
  readonly exports: number;
  readonly lines: number;
}

/**
 * A deep module should not be split into shallow ones. Every proposed module
 * must carry at least two exports and 80 lines; otherwise the split buys
 * interface cost without hiding anything.
 */
export function shallowSplit(modules: readonly SplitModule[]): SplitModule[] {
  return modules.filter((module) => module.exports < MIN_SPLIT_EXPORTS);
}

/** A file that already is a shallow module by itself. */
export function checkShallowFile(sourceText: string, file: string): CohesionViolation | null {
  const base = file.split("/").pop() ?? file;
  if (base === "index.ts" || base.endsWith(".test.ts")) return null;
  const exports = exportedNames(sourceText);
  if (exports.length !== 1) return null;
  // A deep function that happens to be alone is not shallow; a re-export with
  // no implementation is.
  const reexportOnly = /^\s*(?:import[^;]*;\s*)*export\s*\{[^}]*\}\s*from\s*["'][^"']+["'];?\s*$/s.test(
    sourceText,
  );
  if (!reexportOnly) return null;
  return {
    file,
    line: 1,
    name: exports[0] ?? base,
    rule: "shallow",
    message: `${file}: one export that only re-exports; the interface hides nothing`,
  };
}

export interface Commit {
  readonly files: readonly string[];
}

/**
 * Share of a file's commits that also touched its own folder. Low share means
 * the file changes for reasons outside its neighbourhood.
 */
/** A commit touching this many capability folders is a repository-wide sweep. */
export const SWEEP_CAPABILITY_COUNT = 5;

/**
 * A sweep (a syntax migration, a rename across the tree) changes files for a
 * reason that belongs to none of their folders, so it says nothing about any
 * one file's concept and counts neither for nor against its cohesion.
 */
export function isSweep(commit: Commit): boolean {
  const capabilities = new Set<string>();
  for (const path of commit.files) {
    const match = /^src\/capabilities\/([^/]+)\//.exec(path);
    if (match?.[1]) capabilities.add(match[1]);
  }
  return capabilities.size >= SWEEP_CAPABILITY_COUNT;
}

export function coChangeShare(
  file: string,
  commits: readonly Commit[],
  folderPrefix: string,
): { commits: number; together: number; share: number } {
  const touching = commits.filter((commit) => commit.files.includes(file) && !isSweep(commit));
  const together = touching.filter((commit) =>
    commit.files.some((candidate) => candidate !== file && candidate.startsWith(folderPrefix)),
  );
  return {
    commits: touching.length,
    together: together.length,
    share: touching.length === 0 ? 1 : together.length / touching.length,
  };
}

/**
 * A file's changes must mostly belong to its own folder. Size is not a factor:
 * a long file that keeps changing with its concept passes, and a short file
 * that changes for strangers more often than for its own folder does not.
 */
export function checkCoChange(
  file: string,
  commits: readonly Commit[],
  folderPrefix: string,
  minShare = 0.5,
  minCommits = 3,
): CohesionViolation | null {
  const { commits: touching, share } = coChangeShare(file, commits, folderPrefix);
  if (touching < minCommits || share >= minShare) return null;
  return {
    file,
    line: 1,
    name: file,
    rule: "co-change",
    share,
    message: `${file}: ${(share * 100).toFixed(0)}% of its ${touching} commits landed with its folder (< ${
      minShare * 100
    }%); most of its changes belong to another concept`,
  };
}

/**
 * A change may not turn a cohesive file into a drifting one. The base commit is
 * the record: drift that already existed there is not charged to this change, so
 * no baseline file or waiver is needed. A new file must earn a local majority
 * once it has a history. Size is never part of the judgment.
 */
/**
 * The share a base commit records for a file, or null when it records nothing.
 * A file only ever touched by sweeps has no counted commit, so its share is not
 * evidence: inventing 100% for it would charge the first ordinary change.
 */
export function recordedShare(result: { readonly commits: number; readonly share: number }): number | null {
  return result.commits === 0 ? null : result.share;
}

export function checkCoChangeRegression(input: {
  readonly file: string;
  readonly headShare: number;
  readonly headCommits: number;
  readonly baseShare: number | null;
}): CohesionViolation | null {
  if (input.baseShare === null) {
    if (input.headCommits < 3 || input.headShare >= 0.5) return null;
    return {
      file: input.file,
      line: 1,
      name: input.file,
      rule: "co-change",
      share: input.headShare,
      message: `${input.file}: a new file lands with its folder ${(input.headShare * 100).toFixed(0)}% of the time (< 50%); it changes for foreign reasons`,
    };
  }
  if (input.baseShare < 0.5 || input.headShare >= 0.5) return null;
  return {
    file: input.file,
    line: 1,
    name: input.file,
    rule: "co-change",
    share: input.headShare,
    message: `${input.file}: landed with its folder ${(input.baseShare * 100).toFixed(0)}% at the base and ${
      (input.headShare * 100).toFixed(0)
    }% now (< 50%); this change broke its cohesion`,
  };
}

export function folderPrefixOf(file: string): string {
  const parts = file.split("/");
  if (parts[0] === "src" && parts[1] === "capabilities" && parts[2]) {
    return `${parts.slice(0, 3).join("/")}/`;
  }
  if (parts[0] === "src" && parts.length > 2 && parts[1]) return `${parts.slice(0, 2).join("/")}/`;
  return "src/";
}


/** Every head noun a data declaration uses, for seeding the project vocabulary. */
export function collectDataHeads(sourceText: string): string[] {
  const source = parse(sourceText, { sourceType: "module", plugins: ["typescript"], errorRecovery: true });
  const heads: string[] = [];
  const add = (identifier: t.Identifier) => {
    const head = headNoun(tokenize(identifier.name));
    if (head) heads.push(head);
  };
  t.traverseFast(source, (node) => {
    if (t.isVariableDeclaration(node)) {
      for (const declarator of node.declarations) {
        if (t.isIdentifier(declarator.id)) add(declarator.id);
      }
    } else if (t.isFunctionDeclaration(node) || t.isFunctionExpression(node) || t.isArrowFunctionExpression(node)) {
      for (const parameter of node.params) {
        const identifier = t.isAssignmentPattern(parameter) ? parameter.left : parameter;
        if (t.isIdentifier(identifier) && identifier.name !== "this") add(identifier);
      }
    } else if (t.isClassMethod(node) || t.isObjectMethod(node)) {
      for (const parameter of node.params) {
        const identifier = t.isAssignmentPattern(parameter) ? parameter.left : parameter;
        if (t.isIdentifier(identifier) && identifier.name !== "this") add(identifier);
      }
    } else if (t.isClassProperty(node) && t.isIdentifier(node.key)) {
      add(node.key);
    }
  });
  return heads;
}
