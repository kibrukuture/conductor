import type { Database } from "bun:sqlite";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VerifyCommit } from "#src/agent/verify-commit.ts";
import { verifyArtifact } from "#src/capabilities/artifacts/index.ts";
import { openShellCommand } from "#src/runtime/program/project-command.ts";
import { asRecord, hashString, textOf } from "#src/shared/core.ts";
import { resolveInside } from "#src/shared/fs.ts";

export type AcceptanceCriterion =
  | {
      kind: "command";
      command: string;
      cwd?: string | undefined;
      timeoutMs?: number | undefined;
      expectedExit?: number | undefined;
      expectedStdout?: string | undefined;
      /** Record the run with asciinema and keep a cast and clip as evidence. */
      record?: boolean | undefined;
    }
  | {
      kind: "file";
      path: string;
      exists?: boolean | undefined;
      contains?: string | undefined;
      sha256?: string | undefined;
    }
  | {
      kind: "artifact";
      path: string;
      mediaType?: string | undefined;
      minBytes?: number | undefined;
      mustChange?: boolean | undefined;
      /** A committed image the artifact is compared against. */
      baseline?: string | undefined;
    }
  | {
      kind: "sql";
      /** One read-only SELECT. A semicolon or a write is refused. */
      query: string;
      /** A scalar, or a row set when this is an array. Missing means at least one row. */
      expected?: unknown;
    }
  | {
      kind: "event";
      /** The truth_events.event value, for example plan.merged. */
      name: string;
      /** Payload fields that must equal these values. */
      filter?: Record<string, string | number | boolean> | undefined;
      minCount?: number | undefined;
      /** Only events at or after the step's run start. */
      sinceStepStart?: boolean | undefined;
    }
  | { kind: "model"; rubric: string; maxTokens?: number | undefined };

export interface CriterionResult {
  kind: AcceptanceCriterion["kind"];
  hasPassed: boolean;
  detail: string;
  exitCode?: number | null | undefined;
  output?: string | undefined;
  durationMs?: number | undefined;
}

export interface VerificationResult {
  hasPassed: boolean;
  isRetryable: boolean;
  results: CriterionResult[];
  failureSummary: string;
  outputTail: string;
}

export interface JudgeContext {
  stepTitle: string;
  diff?: string | undefined;
}

export interface VerifyContext extends VerifyCommit {
  workspaceRoot: string;
  env?: Record<string, string> | undefined;
  judge?: ((rubric: string, context: JudgeContext) => Promise<{ hasPassed: boolean; reason: string }>) | undefined;
  stepTitle?: string | undefined;
  diff?: string | undefined;
  maxOutputBytes?: number | undefined;
  defaultTimeoutMs?: number | undefined;
  /** Needed by mustChange, which compares against stored artifacts. */
  db?: Database | undefined;
  /** The run start, so an event criterion can ignore earlier events. */
  sinceMs?: number | undefined;
}

function tail(text: string, maxBytes: number): string {
  const lines = text.split("\n");
  const tailLines: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined) break;
    bytes += line.length + 1;
    if (bytes > maxBytes) break;
    tailLines.unshift(line);
  }
  return tailLines.join("\n");
}

async function runCommand(
  criterion: Extract<AcceptanceCriterion, { kind: "command" }>,
  ctx: VerifyContext,
): Promise<CriterionResult> {
  const cwd = criterion.cwd ? resolveInside(ctx.workspaceRoot, criterion.cwd) : ctx.workspaceRoot;
  const timeoutMs = criterion.timeoutMs ?? ctx.defaultTimeoutMs ?? 10 * 60 * 1000;
  const started = Date.now();
  // Capture to files, not pipes: a fast command can close a pipe before the
  // reader drains it, and an empty failure loses the file attribution.
  const captureDir = mkdtempSync(join(tmpdir(), "conductor-acceptance-"));
  const outputPath = join(captureDir, "stdout");
  const errorPath = join(captureDir, "stderr");
  const outputStream = openSync(outputPath, "w");
  const errorStream = openSync(errorPath, "w");
  const projectCommand = openShellCommand(criterion.command, ctx.workspaceRoot, ctx.env);
  const proc = Bun.spawn(projectCommand.args, {
    cwd,
    env: projectCommand.env,
    // Never let an acceptance command wait on input.
    stdin: "ignore",
    stdout: outputStream,
    stderr: errorStream,
    // Own process group, so a timeout can kill grandchildren too.
    detached: true,
  });
  let hasTimedOut = false;
  const timer = setTimeout(() => {
    hasTimedOut = true;
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  }, timeoutMs);
  let exitCode: number | null = null;
  try {
    exitCode = await proc.exited;
  } finally {
    clearTimeout(timer);
    try {
      // A server the command left running ends with it.
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // nothing was left
    }
    projectCommand.close();
    closeSync(outputStream);
    closeSync(errorStream);
  }
  const outputText = readFileSync(outputPath, "utf8");
  const errorText = readFileSync(errorPath, "utf8");
  rmSync(captureDir, { recursive: true, force: true });
  const output = `${outputText}${errorText}`;
  const expectedExit = criterion.expectedExit ?? 0;
  const isExitOk = exitCode === expectedExit;
  const stdoutOk = !criterion.expectedStdout || outputText.includes(criterion.expectedStdout);
  const hasPassed = !hasTimedOut && isExitOk && stdoutOk;
  const detail = hasTimedOut
    ? `command timed out after ${timeoutMs}ms`
    : hasPassed
      ? `exit ${exitCode}, expected ${expectedExit}`
      : `exit ${exitCode}, expected ${expectedExit}${stdoutOk ? "" : `, stdout missing ${JSON.stringify(criterion.expectedStdout)}`}`;
  return {
    kind: "command",
    hasPassed,
    detail,
    exitCode,
    output: tail(output, ctx.maxOutputBytes ?? 8000),
    durationMs: Date.now() - started,
  };
}

async function runFile(
  criterion: Extract<AcceptanceCriterion, { kind: "file" }>,
  ctx: VerifyContext,
): Promise<CriterionResult> {
  const path = resolveInside(ctx.workspaceRoot, criterion.path);
  const exists = existsSync(path);
  if (criterion.exists !== undefined && criterion.exists !== exists) {
    return { kind: "file", hasPassed: false, detail: `${criterion.path} ${exists ? "exists" : "does not exist"}` };
  }
  if (!exists) {
    const checksContent = criterion.contains !== undefined || criterion.sha256 !== undefined;
    return {
      kind: "file",
      hasPassed: !checksContent,
      detail: checksContent ? `${criterion.path} does not exist` : `${criterion.path} absent as expected`,
    };
  }
  if (criterion.contains !== undefined) {
    const content = await Bun.file(path).text();
    if (!content.includes(criterion.contains)) {
      return {
        kind: "file",
        hasPassed: false,
        detail: `${criterion.path} does not contain ${JSON.stringify(criterion.contains)}`,
      };
    }
  }
  if (criterion.sha256 !== undefined) {
    const content = await Bun.file(path).arrayBuffer();
    const digest = new Bun.CryptoHasher("sha256").update(content).digest("hex");
    if (digest !== criterion.sha256) {
      return { kind: "file", hasPassed: false, detail: `${criterion.path} sha256 ${digest} != ${criterion.sha256}` };
    }
  }
  return { kind: "file", hasPassed: true, detail: `${criterion.path} accepted` };
}

function canonical(input: unknown): string {
  if (Array.isArray(input)) return `[${input.map((entry) => canonical(entry)).join(",")}]`;
  const inputRecord = asRecord(input);
  if (inputRecord) {
    const entries = Object.entries(inputRecord).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
  }
  return JSON.stringify(input);
}

/**
 * Conductor's own database, as the engine passed it. There is no fallback: a
 * database found in the project folder is the agent's to write, so a criterion
 * without Conductor's database fails instead of trusting one.
 */
function openReadOnly(ctx: VerifyContext): { db: Database; close: () => void } {
  if (ctx.db) return { db: ctx.db, close: () => undefined };
  throw new Error("this criterion reads Conductor's database, and none was given");
}

function readOnlyQuery(query: string): string {
  const text = query.trim();
  if (!/^(select|with)\b/i.test(text)) throw new Error("sql acceptance must start with SELECT or WITH");
  if (/;/.test(text) || /--|\/\*/.test(text)) throw new Error("sql acceptance must be one statement without a comment");
  return text;
}

function runSql(criterion: Extract<AcceptanceCriterion, { kind: "sql" }>, ctx: VerifyContext): CriterionResult {
  const started = Date.now();
  try {
    const query = readOnlyQuery(criterion.query);
    const { db, close } = openReadOnly(ctx);
    try {
      const rows = db.query<Record<string, unknown>, []>(query).all();
      if (Array.isArray(criterion.expected)) {
        const actual = canonical(rows);
        const expected = canonical(criterion.expected);
        const hasPassed = actual === expected;
        return {
          kind: "sql",
          hasPassed,
          detail: hasPassed ? `${rows.length} row(s) matched` : `row set ${actual} != ${expected}`,
          durationMs: Date.now() - started,
        };
      }
      if (rows.length === 0) return { kind: "sql", hasPassed: false, detail: "the query returned no rows" };
      const first = rows[0];
      const firstField = first ? Object.values(first)[0] : undefined;
      if (criterion.expected !== undefined && typeof criterion.expected === "object") {
        return {
          kind: "sql",
          hasPassed: false,
          detail: "sql scalar expected must be a primitive; use an array for a row set",
        };
      }
      if (criterion.expected === undefined) {
        return {
          kind: "sql",
          hasPassed: true,
          detail: `scalar ${textOf(firstField)}`,
          durationMs: Date.now() - started,
        };
      }
      const hasPassed = textOf(firstField) === textOf(criterion.expected);
      return {
        kind: "sql",
        hasPassed,
        detail: hasPassed
          ? `scalar ${textOf(firstField)} matched`
          : `scalar ${textOf(firstField)} != ${textOf(criterion.expected)}`,
        durationMs: Date.now() - started,
      };
    } finally {
      close();
    }
  } catch (error) {
    return {
      kind: "sql",
      hasPassed: false,
      detail: `sql failed: ${error instanceof Error ? error.message : String(error)}`,
      durationMs: Date.now() - started,
    };
  }
}

function runEvent(criterion: Extract<AcceptanceCriterion, { kind: "event" }>, ctx: VerifyContext): CriterionResult {
  const started = Date.now();
  try {
    if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(criterion.name)) throw new Error("event name is not plain");
    const payloadFields = Object.entries(criterion.filter ?? {});
    for (const [key] of payloadFields) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`event filter key is not plain: ${key}`);
    }
    const since = criterion.sinceStepStart === false ? 0 : (ctx.sinceMs ?? 0);
    const conditions = [
      "event = ?",
      "created_at >= ?",
      ...payloadFields.map(([key]) => `json_extract(payload_json, '$.${key}') = ?`),
    ];
    const params: (string | number)[] = [
      criterion.name,
      since,
      ...payloadFields.map(([, fieldTerm]) => (typeof fieldTerm === "boolean" ? (fieldTerm ? 1 : 0) : fieldTerm)),
    ];
    const { db, close } = openReadOnly(ctx);
    try {
      const row = db
        .query<{ n: number }, (string | number)[]>(
          `SELECT COUNT(*) AS n FROM truth_events WHERE ${conditions.join(" AND ")}`,
        )
        .get(...params);
      const count = row?.n ?? 0;
      const wanted = criterion.minCount ?? 1;
      return {
        kind: "event",
        hasPassed: count >= wanted,
        detail: `${count} ${criterion.name} event(s) since ${since} (need ${wanted})`,
        durationMs: Date.now() - started,
      };
    } finally {
      close();
    }
  } catch (error) {
    return {
      kind: "event",
      hasPassed: false,
      detail: `event failed: ${error instanceof Error ? error.message : String(error)}`,
      durationMs: Date.now() - started,
    };
  }
}

async function runModel(
  criterion: Extract<AcceptanceCriterion, { kind: "model" }>,
  ctx: VerifyContext,
): Promise<CriterionResult> {
  if (!ctx.judge) {
    return { kind: "model", hasPassed: false, detail: "no model judge configured" };
  }
  const verdict = await ctx.judge(criterion.rubric, { stepTitle: ctx.stepTitle ?? "", diff: ctx.diff });
  return {
    kind: "model",
    hasPassed: verdict.hasPassed,
    detail: `${verdict.reason} (rubric hash ${hashString(criterion.rubric)})`,
  };
}

const NON_RETRYABLE =
  /(command not found|not found: |permission denied|unauthorized|forbidden|authentication|invalid api key|no such file or directory: .*credential|no such table)/i;

export interface Attribution {
  /** True when the failure could be caused by the changed files (or names none). */
  related: boolean;
  mentioned: string[];
  foreignFiles: string[];
}

const FILE_MENTION =
  /(?:^|[\s("'`[(])((?:[\w.@-]+\/)*[\w.@-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|css|scss|html|py|go|rs|java|kt|swift|c|h|cc|cpp|sh|yml|yaml|toml|sql|txt|vela))(?::\d+)?/gm;

/**
 * Reads file paths lines of a failure and compares them with the files that
 * actually changed. A failure that only names untouched files is almost
 * always pre-existing breakage, not this step's fault.
 */
export function attributeFailure(
  output: string,
  changedFiles: string[],
  relatedFiles: readonly string[] = [],
): Attribution {
  const mentioned = [...new Set([...output.matchAll(FILE_MENTION)].map((match) => match[1] ?? ""))];
  const changed = changedFiles.map((file) => file.replace(/^\.\//, ""));
  const relatedPaths = relatedFiles.map((file) => file.replace(/^\.\//, ""));
  const isKnownFile = (file: string) =>
    relatedPaths.some((entry) => entry === file || entry.endsWith(`/${file}`) || file.endsWith(`/${entry}`));
  const matchesChanged = (file: string) =>
    isKnownFile(file) ||
    changed.some((change) => change === file || change.endsWith(`/${file}`) || file.endsWith(`/${change}`));
  const foreignFiles = mentioned.filter((file) => !matchesChanged(file));
  return { related: mentioned.length === 0 || foreignFiles.length < mentioned.length, mentioned, foreignFiles };
}

export function classifyRetryable(outcomes: CriterionResult[]): boolean {
  for (const check of outcomes) {
    if (check.hasPassed) continue;
    if (check.kind === "command" && check.exitCode === 127) return false;
    if (check.kind === "model" && check.detail.startsWith("no model judge")) return false;
    if (NON_RETRYABLE.test(check.output ?? "") || NON_RETRYABLE.test(check.detail)) return false;
  }
  return true;
}

export async function runAcceptance(criteria: AcceptanceCriterion[], ctx: VerifyContext): Promise<VerificationResult> {
  if (criteria.length === 0) {
    return { hasPassed: true, isRetryable: true, results: [], failureSummary: "", outputTail: "" };
  }
  const outcomes: CriterionResult[] = [];
  for (const criterion of criteria) {
    if (criterion.kind === "command") outcomes.push(await runCommand(criterion, ctx));
    else if (criterion.kind === "file") outcomes.push(await runFile(criterion, ctx));
    else if (criterion.kind === "artifact") outcomes.push(await verifyArtifact(criterion, ctx));
    else if (criterion.kind === "sql") outcomes.push(runSql(criterion, ctx));
    else if (criterion.kind === "event") outcomes.push(runEvent(criterion, ctx));
    else outcomes.push(await runModel(criterion, ctx));
  }
  const failures = outcomes.filter((r) => !r.hasPassed);
  const hasPassed = failures.length === 0;
  const isRetryable = hasPassed ? true : classifyRetryable(outcomes);
  const failureSummary = hasPassed ? "" : failures.map((f) => `${f.kind}: ${f.detail}`).join("; ");
  const outputTail = tail(failures.map((f) => f.output ?? "").join("\n"), ctx.maxOutputBytes ?? 8000);
  return { hasPassed, isRetryable, results: outcomes, failureSummary, outputTail };
}

export function acceptanceToCommand(criteria: AcceptanceCriterion[]): { command: string; expected: string } {
  const commands = criteria.filter((c) => c.kind === "command");
  if (commands.length > 0) {
    const command = commands.map((c) => c.command).join(" && ");
    return { command, expected: `exit ${commands[0]?.expectedExit ?? 0}` };
  }
  const artifacts = criteria.filter((c) => c.kind === "artifact");
  if (artifacts.length > 0) {
    const command = artifacts
      .map(
        (artifact) =>
          `test -s ${JSON.stringify(artifact.path)} && [ "$(wc -c < ${JSON.stringify(artifact.path)})" -ge ${artifact.minBytes ?? 1} ]`,
      )
      .join(" && ");
    return { command, expected: "every artifact exists and is large enough" };
  }
  const files = criteria.filter((c) => c.kind === "file");
  if (files.length > 0) {
    const checks = files.map((f) => {
      const bits = [`test -e ${JSON.stringify(f.path)}`];
      if (f.contains) bits.push(`grep -q ${JSON.stringify(f.contains)} ${JSON.stringify(f.path)}`);
      return bits.join(" && ");
    });
    return { command: checks.join(" && "), expected: "all file checks pass" };
  }
  return { command: "true", expected: "exit 0" };
}
