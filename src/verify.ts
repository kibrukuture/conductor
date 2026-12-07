import type { Database } from "bun:sqlite";
import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { ConductorError, hashString } from "./shared/core";

export type AcceptanceCriterion =
  | {
      kind: "command";
      command: string;
      cwd?: string;
      timeoutMs?: number;
      expectedExit?: number;
      expectedStdout?: string;
    }
  | { kind: "file"; path: string; exists?: boolean; contains?: string; sha256?: string }
  | { kind: "artifact"; path: string; mediaType?: string; minBytes?: number; mustChange?: boolean }
  | { kind: "model"; rubric: string; maxTokens?: number };

export interface CriterionResult {
  kind: AcceptanceCriterion["kind"];
  passed: boolean;
  detail: string;
  exitCode?: number | null;
  output?: string;
  durationMs?: number;
}

export interface VerificationResult {
  passed: boolean;
  retryable: boolean;
  results: CriterionResult[];
  failureSummary: string;
  outputTail: string;
}

export interface JudgeContext {
  stepTitle: string;
  diff?: string;
}

export interface VerifyContext {
  workspaceRoot: string;
  env?: Record<string, string>;
  judge?: (rubric: string, context: JudgeContext) => Promise<{ passed: boolean; reason: string }>;
  stepTitle?: string;
  diff?: string;
  maxOutputBytes?: number;
  defaultTimeoutMs?: number;
  /** Needed by mustChange, which compares against stored artifacts. */
  db?: Database;
}

export function resolveInside(root: string, relative: string): string {
  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const target = resolve(realRoot, relative);
  const realTarget = existsSync(target) ? realpathSync(target) : target;
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new ConductorError("policy_denied", `path escapes workspace root: ${relative}`);
  }
  return realTarget;
}

function tail(text: string, maxBytes: number): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    bytes += line.length + 1;
    if (bytes > maxBytes) break;
    out.unshift(line);
  }
  return out.join("\n");
}

async function runCommand(
  criterion: Extract<AcceptanceCriterion, { kind: "command" }>,
  ctx: VerifyContext,
): Promise<CriterionResult> {
  const cwd = criterion.cwd ? resolveInside(ctx.workspaceRoot, criterion.cwd) : ctx.workspaceRoot;
  const timeoutMs = criterion.timeoutMs ?? ctx.defaultTimeoutMs ?? 10 * 60 * 1000;
  const started = Date.now();
  const proc = Bun.spawn(["sh", "-c", criterion.command], {
    cwd,
    env: { ...process.env, ...(ctx.env ?? {}) },
    // Never let an acceptance command wait on input.
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // Own process group, so a timeout can kill grandchildren too. Otherwise a
    // child holding the pipe open makes the read below never return.
    detached: true,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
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
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const output = `${stdout}${stderr}`;
  const expectedExit = criterion.expectedExit ?? 0;
  const exitOk = exitCode === expectedExit;
  const stdoutOk = !criterion.expectedStdout || stdout.includes(criterion.expectedStdout);
  const passed = !timedOut && exitOk && stdoutOk;
  const detail = timedOut
    ? `command timed out after ${timeoutMs}ms`
    : passed
      ? `exit ${exitCode}, expected ${expectedExit}`
      : `exit ${exitCode}, expected ${expectedExit}${stdoutOk ? "" : `, stdout missing ${JSON.stringify(criterion.expectedStdout)}`}`;
  return {
    kind: "command",
    passed,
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
    return { kind: "file", passed: false, detail: `${criterion.path} ${exists ? "exists" : "does not exist"}` };
  }
  if (!exists) {
    const checksContent = criterion.contains !== undefined || criterion.sha256 !== undefined;
    return {
      kind: "file",
      passed: !checksContent,
      detail: checksContent ? `${criterion.path} does not exist` : `${criterion.path} absent as expected`,
    };
  }
  if (criterion.contains !== undefined) {
    const content = await Bun.file(path).text();
    if (!content.includes(criterion.contains)) {
      return {
        kind: "file",
        passed: false,
        detail: `${criterion.path} does not contain ${JSON.stringify(criterion.contains)}`,
      };
    }
  }
  if (criterion.sha256 !== undefined) {
    const content = await Bun.file(path).arrayBuffer();
    const digest = new Bun.CryptoHasher("sha256").update(content).digest("hex");
    if (digest !== criterion.sha256) {
      return { kind: "file", passed: false, detail: `${criterion.path} sha256 ${digest} != ${criterion.sha256}` };
    }
  }
  return { kind: "file", passed: true, detail: `${criterion.path} accepted` };
}

async function runArtifact(
  criterion: Extract<AcceptanceCriterion, { kind: "artifact" }>,
  ctx: VerifyContext,
): Promise<CriterionResult> {
  const path = resolveInside(ctx.workspaceRoot, criterion.path);
  if (!existsSync(path)) {
    return { kind: "artifact", passed: false, detail: `${criterion.path} does not exist` };
  }
  const content = await Bun.file(path).arrayBuffer();
  const minBytes = criterion.minBytes ?? 1;
  if (content.byteLength < minBytes) {
    return {
      kind: "artifact",
      passed: false,
      detail: `${criterion.path} is ${content.byteLength} bytes, below the ${minBytes} byte minimum`,
    };
  }
  const digest = new Bun.CryptoHasher("sha256").update(content).digest("hex");
  if (criterion.mustChange && ctx.db) {
    const previous = ctx.db
      .query("SELECT sha256 FROM artifacts WHERE path IN (?, ?) ORDER BY created_at DESC LIMIT 1")
      .get(path, criterion.path) as { sha256: string } | null;
    if (previous?.sha256 === digest) {
      return {
        kind: "artifact",
        passed: false,
        detail: `${criterion.path} did not change since the last run (sha256 ${digest.slice(0, 12)})`,
      };
    }
  }
  return {
    kind: "artifact",
    passed: true,
    detail: `${criterion.path} ${content.byteLength} bytes, sha256 ${digest.slice(0, 12)}`,
    output: digest,
  };
}

async function runModel(
  criterion: Extract<AcceptanceCriterion, { kind: "model" }>,
  ctx: VerifyContext,
): Promise<CriterionResult> {
  if (!ctx.judge) {
    return { kind: "model", passed: false, detail: "no model judge configured" };
  }
  const verdict = await ctx.judge(criterion.rubric, { stepTitle: ctx.stepTitle ?? "", diff: ctx.diff });
  return {
    kind: "model",
    passed: verdict.passed,
    detail: `${verdict.reason} (rubric hash ${hashString(criterion.rubric)})`,
  };
}

const NON_RETRYABLE =
  /(command not found|not found: |permission denied|unauthorized|forbidden|authentication|invalid api key|no such file or directory: .*credential)/i;

export interface Attribution {
  /** True when the failure could be caused by the changed files (or names none). */
  related: boolean;
  mentioned: string[];
  foreignFiles: string[];
}

const FILE_MENTION =
  /(?:^|[\s("'`[(])((?:[\w.@-]+\/)*[\w.@-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|css|scss|html|py|go|rs|java|kt|swift|c|h|cc|cpp|sh|yml|yaml|toml|sql|txt|vela))(?::\d+)?/gm;

/**
 * Reads file paths out of a failure and compares them with the files that
 * actually changed. A failure that only names untouched files is almost
 * always pre-existing breakage, not this step's fault.
 */
export function attributeFailure(output: string, changedFiles: string[]): Attribution {
  const mentioned = [...new Set([...output.matchAll(FILE_MENTION)].map((match) => match[1]!))];
  const changed = changedFiles.map((file) => file.replace(/^\.\//, ""));
  const matchesChanged = (file: string) =>
    changed.some((change) => change === file || change.endsWith(`/${file}`) || file.endsWith(`/${change}`));
  const foreignFiles = mentioned.filter((file) => !matchesChanged(file));
  return { related: mentioned.length === 0 || foreignFiles.length < mentioned.length, mentioned, foreignFiles };
}

export function classifyRetryable(results: CriterionResult[]): boolean {
  for (const result of results) {
    if (result.passed) continue;
    if (result.kind === "command" && result.exitCode === 127) return false;
    if (result.kind === "model" && result.detail.startsWith("no model judge")) return false;
    if (NON_RETRYABLE.test(result.output ?? "") || NON_RETRYABLE.test(result.detail)) return false;
  }
  return true;
}

export async function runAcceptance(criteria: AcceptanceCriterion[], ctx: VerifyContext): Promise<VerificationResult> {
  if (criteria.length === 0) {
    return { passed: true, retryable: true, results: [], failureSummary: "", outputTail: "" };
  }
  const results: CriterionResult[] = [];
  for (const criterion of criteria) {
    if (criterion.kind === "command") results.push(await runCommand(criterion, ctx));
    else if (criterion.kind === "file") results.push(await runFile(criterion, ctx));
    else if (criterion.kind === "artifact") results.push(await runArtifact(criterion, ctx));
    else results.push(await runModel(criterion, ctx));
  }
  const failures = results.filter((r) => !r.passed);
  const passed = failures.length === 0;
  const retryable = passed ? true : classifyRetryable(results);
  const failureSummary = passed ? "" : failures.map((f) => `${f.kind}: ${f.detail}`).join("; ");
  const outputTail = tail(failures.map((f) => f.output ?? "").join("\n"), ctx.maxOutputBytes ?? 8000);
  return { passed, retryable, results, failureSummary, outputTail };
}

export function acceptanceToCommand(criteria: AcceptanceCriterion[]): { command: string; expected: string } {
  const commands = criteria.filter((c): c is Extract<AcceptanceCriterion, { kind: "command" }> => c.kind === "command");
  if (commands.length > 0) {
    const command = commands.map((c) => c.command).join(" && ");
    return { command, expected: `exit ${commands[0]!.expectedExit ?? 0}` };
  }
  const artifacts = criteria.filter(
    (c): c is Extract<AcceptanceCriterion, { kind: "artifact" }> => c.kind === "artifact",
  );
  if (artifacts.length > 0) {
    const command = artifacts
      .map(
        (artifact) =>
          `test -s ${JSON.stringify(artifact.path)} && [ "$(wc -c < ${JSON.stringify(artifact.path)})" -ge ${artifact.minBytes ?? 1} ]`,
      )
      .join(" && ");
    return { command, expected: "every artifact exists and is large enough" };
  }
  const files = criteria.filter((c): c is Extract<AcceptanceCriterion, { kind: "file" }> => c.kind === "file");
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
