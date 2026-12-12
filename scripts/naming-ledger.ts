import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isOneOf, isRecord, stringList } from "#src/shared/core.ts";
import { join } from "node:path";
import { parse } from "@babel/parser";
import * as t from "@babel/types";
import { headNoun, significantTypeTokens, tokenize } from "#scripts/naming-rules.ts";

export type DeclarationKind = "variable" | "parameter" | "property" | "function";

export interface DeclarationSignature {
  readonly kind: DeclarationKind;
  /** Explicit types the declaration exposes: its own, its params, its return. */
  readonly types: readonly string[];
  readonly isAsync?: boolean;
}

export interface NamingDeclaration {
  readonly file: string;
  readonly line: number;
  readonly actual: string;
  readonly signature: DeclarationSignature;
}

export type LedgerVerdict = "match" | "mismatch" | "unpredictable";
const VERDICTS = ["match", "mismatch", "unpredictable"] as const;
const DECLARATION_KINDS = ["variable", "parameter", "property", "function"] as const;

export interface LedgerEntry {
  readonly file: string;
  readonly line: number;
  readonly kind: DeclarationKind;
  readonly actual: string;
  readonly predicted: string | null;
  readonly facts: readonly string[];
  readonly verdict: LedgerVerdict;
  readonly reason: string;
}

export interface NamingLedger {
  readonly step: string;
  readonly generatedAt: string;
  readonly entries: readonly LedgerEntry[];
  readonly summary: { readonly match: number; readonly mismatch: number; readonly unpredictable: number };
}

export interface Prediction {
  readonly predicted: string | null;
  readonly facts: readonly string[];
  readonly reason: string;
}

const PRIMITIVES = new Set(["string", "number", "boolean", "unknown", "void", "never", "any", "object"]);

function camel(tokens: readonly string[]): string {
  return tokens
    .map((token, index) => (index === 0 ? token : token.charAt(0).toUpperCase() + token.slice(1)))
    .join("");
}

/**
 * Predicts the name from the signature alone. Only significant type tokens
 * count: `PlanRow` predicts `plan`, `SavingsAccount` predicts `savingsAccount`,
 * `number` predicts nothing.
 */
export function blindPredict(signature: DeclarationSignature): Prediction {
  const facts: string[] = [];
  for (const type of signature.types) {
    const text = type.trim();
    if (text.startsWith("{") || text.startsWith("(") || PRIMITIVES.has(text)) continue;
    for (const token of significantTypeTokens(text)) {
      if (!facts.includes(token)) facts.push(token);
    }
  }
  if (facts.length === 0) {
    return { predicted: null, facts: [], reason: "no significant type fact to predict from" };
  }
  return { predicted: camel(facts), facts, reason: `predicted from ${signature.types.join(" | ")}` };
}

/** Compares the actual name with the facts the signature exposes. */
export function verifyDeclaration(declaration: NamingDeclaration): LedgerEntry {
  const prediction = blindPredict(declaration.signature);
  const base = {
    file: declaration.file,
    line: declaration.line,
    kind: declaration.signature.kind,
    actual: declaration.actual,
    predicted: prediction.predicted,
    facts: prediction.facts,
  };
  if (!prediction.predicted) {
    return { ...base, verdict: "unpredictable", reason: prediction.reason };
  }
  const actualTokens = tokenize(declaration.actual);
  const actualHead = headNoun(actualTokens);
  const predictedHead = headNoun(tokenize(prediction.predicted));
  const missing = prediction.facts.filter((fact) => !actualTokens.includes(fact));
  if (missing.length > 0) {
    return {
      ...base,
      verdict: "mismatch",
      reason: `${declaration.actual} hides ${missing.join(", ")}; the signature predicts ${prediction.predicted}`,
    };
  }
  if (actualHead !== predictedHead) {
    return {
      ...base,
      verdict: "mismatch",
      reason: `${declaration.actual} ends in head "${actualHead ?? "?"}", not "${predictedHead ?? "?"}"`,
    };
  }
  return { ...base, verdict: "match", reason: `${declaration.actual} carries every fact of ${prediction.predicted}` };
}

function annotationText(source: string, node: t.Identifier): string | null {
  const start = node.typeAnnotation?.start;
  const end = node.typeAnnotation?.end;
  if (typeof start !== "number" || typeof end !== "number") return null;
  return source.slice(start, end).replace(/^:\s*/, "").trim();
}

function typeNodeText(source: string, node: t.Node | null | undefined): string | null {
  if (!node) return null;
  if (typeof node.start !== "number" || typeof node.end !== "number") return null;
  return source
    .slice(node.start, node.end)
    .replace(/^:\s*/, "")
    .trim();
}

/** Extracts the typed declarations a blind reader can judge. */
export function collectDeclarations(sourceText: string, file: string): NamingDeclaration[] {
  const source = parse(sourceText, { sourceType: "module", plugins: ["typescript"], errorRecovery: true });
  const declarations: NamingDeclaration[] = [];
  const lineOf = (node: t.Node): number => node.loc?.start.line ?? 1;

  const addVariable = (node: t.Identifier) => {
    const annotation = annotationText(sourceText, node);
    if (!annotation) return;
    declarations.push({
      file,
      line: lineOf(node),
      actual: node.name,
      signature: { kind: "variable", types: [annotation] },
    });
  };

  const addParameter = (node: t.Node) => {
    const identifier = t.isAssignmentPattern(node) ? node.left : node;
    if (!t.isIdentifier(identifier)) return;
    const annotation = annotationText(sourceText, identifier);
    if (!annotation) return;
    declarations.push({
      file,
      line: lineOf(identifier),
      actual: identifier.name,
      signature: { kind: "parameter", types: [annotation] },
    });
  };

  const addFunction = (node: t.FunctionDeclaration | t.FunctionExpression | t.ClassMethod | t.ObjectMethod) => {
    const name = t.isFunctionDeclaration(node) || t.isFunctionExpression(node) ? node.id?.name : undefined;
    const key = "key" in node && t.isIdentifier(node.key) ? node.key.name : undefined;
    const actual = name ?? key;
    if (!actual) return;
    // A function's name follows its result, not every parameter type; each
    // parameter is verified as its own declaration.
    const returns = typeNodeText(sourceText, node.returnType);
    if (!returns) return;
    const types = [returns];
    declarations.push({
      file,
      line: lineOf(node),
      actual,
      signature: { kind: "function", types, isAsync: node.async },
    });
  };

  t.traverseFast(source, (node) => {
    if (t.isVariableDeclaration(node)) {
      for (const declarator of node.declarations) {
        if (t.isIdentifier(declarator.id)) addVariable(declarator.id);
      }
    } else if (t.isFunctionDeclaration(node) || t.isFunctionExpression(node)) {
      for (const parameter of node.params) addParameter(parameter);
      addFunction(node);
    } else if (t.isArrowFunctionExpression(node)) {
      for (const parameter of node.params) addParameter(parameter);
    } else if (t.isClassMethod(node) || t.isObjectMethod(node)) {
      for (const parameter of node.params) addParameter(parameter);
      addFunction(node);
    }
  });
  return declarations;
}

export function buildLedger(
  step: string,
  declarations: readonly NamingDeclaration[],
  now = Date.now(),
): NamingLedger {
  const entries = declarations.map(verifyDeclaration);
  return {
    step,
    generatedAt: new Date(now).toISOString(),
    entries,
    summary: {
      match: entries.filter((entry) => entry.verdict === "match").length,
      mismatch: entries.filter((entry) => entry.verdict === "mismatch").length,
      unpredictable: entries.filter((entry) => entry.verdict === "unpredictable").length,
    },
  };
}

export function ledgerFileName(step: string): string {
  const name = step
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (!name) throw new Error("a ledger needs a non-empty step name");
  return `${name}.json`;
}

export function writeLedger(directory: string, ledger: NamingLedger): string {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, ledgerFileName(ledger.step));
  writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`);
  return path;
}

export type LedgerReadResult = { ok: true; ledger: NamingLedger } | { ok: false; reason: string };

/** Validates a ledger at the boundary instead of trusting JSON. */
export function readLedger(path: string): LedgerReadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (!isRecord(parsed)) return { ok: false, reason: "ledger is not an object" };
  const body = parsed;
  if (typeof body["step"] !== "string" || body["step"].trim() === "") return { ok: false, reason: "step is missing" };
  if (typeof body["generatedAt"] !== "string") return { ok: false, reason: "generatedAt is missing" };
  if (!Array.isArray(body["entries"])) return { ok: false, reason: "entries is not an array" };
  const entries: LedgerEntry[] = [];
  for (const [index, raw] of body["entries"].entries()) {
    if (!isRecord(raw)) return { ok: false, reason: `entry ${index} is not an object` };
    const entry = raw;
    if (typeof entry["file"] !== "string" || typeof entry["actual"] !== "string") {
      return { ok: false, reason: `entry ${index} lacks file or actual` };
    }
    if (typeof entry["line"] !== "number") return { ok: false, reason: `entry ${index} lacks a line` };
    const facts = stringList(entry["facts"]);
    if (facts === null) return { ok: false, reason: `entry ${index} has bad facts` };
    const verdict = isOneOf(entry["verdict"], VERDICTS) ? entry["verdict"] : null;
    if (verdict === null) return { ok: false, reason: `entry ${index} has an unknown verdict` };
    entries.push({
      file: entry["file"],
      line: entry["line"],
      kind: isOneOf(entry["kind"], DECLARATION_KINDS) ? entry["kind"] : "variable",
      actual: entry["actual"],
      predicted: typeof entry["predicted"] === "string" ? entry["predicted"] : null,
      facts,
      verdict,
      reason: typeof entry["reason"] === "string" ? entry["reason"] : "",
    });
  }
  const mismatches = entries.filter((entry) => entry.verdict === "mismatch").length;
  const unpredictable = entries.filter((entry) => entry.verdict === "unpredictable").length;
  return {
    ok: true,
    ledger: {
      step: body["step"],
      generatedAt: body["generatedAt"],
      entries,
      summary: { match: entries.length - mismatches - unpredictable, mismatch: mismatches, unpredictable },
    },
  };
}

/** Throws when any declaration's name contradicts its signature. */
export function assertLedgerClean(ledger: NamingLedger): void {
  const mismatches = ledger.entries.filter((entry) => entry.verdict === "mismatch");
  if (mismatches.length === 0) return;
  const detail = mismatches
    .slice(0, 10)
    .map((entry) => `${entry.file}:${entry.line} ${entry.actual}: ${entry.reason}`)
    .join("\n");
  throw new Error(`${mismatches.length} declarations disagree with their signatures\n${detail}`);
}

if (import.meta.main) {
  const stepIndex = Bun.argv.indexOf("--step");
  const outIndex = Bun.argv.indexOf("--out");
  const step = stepIndex >= 0 ? Bun.argv[stepIndex + 1] : undefined;
  if (!step) {
    console.error("usage: bun run naming:ledger --step <name> [--out <dir>]");
    process.exit(2);
  }
  const { readdirSync } = await import("node:fs");
  const { join, relative } = await import("node:path");
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(path));
      else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(path);
    }
    return out;
  };
  const root = process.cwd();
  const declarations: NamingDeclaration[] = [];
  for (const file of walk(join(root, "src"))) {
    const rel = relative(root, file);
    declarations.push(...collectDeclarations(readFileSync(file, "utf8"), rel));
  }
  const ledger = buildLedger(step, declarations);
  const directory = outIndex >= 0 ? (Bun.argv[outIndex + 1] ?? ".conductor/ledger") : ".conductor/ledger";
  const path = writeLedger(join(root, directory), ledger);
  console.log(
    `ledger ${path}: ${ledger.summary.match} match, ${ledger.summary.mismatch} mismatch, ${ledger.summary.unpredictable} unpredictable`,
  );
  if (Bun.argv.includes("--assert")) {
    try {
      assertLedgerClean(ledger);
    } catch (error) {
      console.error(String(error));
      process.exit(1);
    }
  }
}
