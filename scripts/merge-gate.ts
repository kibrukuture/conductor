import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  GATE_PATHS,
  hardFindings,
  type MergeCheck,
  type MergeFacts,
  type MergeModel,
  type MergeVerdict,
  reviewMergeChunks,
} from "#src/capabilities/truth/index.ts";
import { parseJson, asRecord, recordList } from "#src/shared/core.ts";

export interface PriorPlanFacts {
  readonly id: string;
  readonly branch: string;
  readonly isMerged: boolean;
  readonly isAbandoned: boolean;
}

/** A prior plan blocks the next one until its branch is merged or abandoned. */
export function priorPlanBlockers(plans: readonly PriorPlanFacts[]): string[] {
  return plans.filter((plan) => !plan.isMerged && !plan.isAbandoned).map((plan) => plan.id);
}

function textOf(input: unknown): string {
  return typeof input === "string" ? input : "";
}

function linesOf(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function gitText(args: readonly string[]): string {
  const run = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString().trim()}`);
  }
  return run.stdout.toString();
}

function readChecks(repo: string, head: string): MergeCheck[] {
  const run = Bun.spawnSync(["gh", "api", `repos/${repo}/commits/${head}/check-runs?per_page=100`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (run.exitCode !== 0) return [];
  const body = parseJson<unknown>(run.stdout.toString(), null);
  const bodyRecord = asRecord(body);
  if (!bodyRecord) return [];
  const checkRuns = bodyRecord["check_runs"];
  if (!Array.isArray(checkRuns)) return [];
  return recordList(checkRuns)
    .filter((check) => check["status"] === "completed" && check["name"] !== "ai-merge-review")
    .map((check) => ({
      name: textOf(check["name"]) || "unknown",
      hasPassed: check["conclusion"] === "success",
      detail: textOf(check["conclusion"]) || "missing conclusion",
    }));
}

function readConflictPaths(base: string, head: string): string[] {
  const run = Bun.spawnSync(["git", "diff", "--check", `${base}...${head}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = `${run.stdout.toString()}${run.stderr.toString()}`;
  return [
    ...new Set(
      text
        .split("\n")
        .filter((line) => line.includes("conflict marker"))
        .map((line) => line.split(":")[0] ?? "")
        .filter((path) => path.length > 0),
    ),
  ];
}

/** A gate change is allowed only when the PR names each changed gate file. */
function gateWorkDeclared(base: string, head: string, changedGatePaths: readonly string[]): boolean {
  if (changedGatePaths.length === 0) return false;
  const commitText = gitText(["log", "--format=%B", `${base}..${head}`]);
  const declared = commitText
    .split("\n")
    .filter((line) => line.startsWith("Conductor-Gate-Work:"))
    .join("\n");
  return changedGatePaths.every((path) => declared.includes(path));
}

interface ReviewSettings {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly judge: string;
}

function readReviewSettings(): ReviewSettings | null {
  const baseUrl = (process.env["CONDUCTOR_REVIEW_BASE_URL"] ?? "").replace(/\/+$/, "");
  const apiKey = process.env["CONDUCTOR_REVIEW_API_KEY"] ?? "";
  const modelList = (process.env["CONDUCTOR_REVIEW_MODELS"] ?? "")
    .split(",")
    .map((model) => model.trim())
    .filter((model) => model.length > 0);
  const judge = (process.env["CONDUCTOR_REVIEW_JUDGE_MODEL"] ?? "").trim();
  if (baseUrl.length === 0 || apiKey.length === 0 || modelList.length === 0) return null;
  const model = modelList[0] ?? "";
  return { baseUrl, apiKey, model, judge: judge.length > 0 ? judge : model };
}

function parseModelReply(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced?.[1] ?? text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  return parseJson<unknown>(candidate.slice(start, end + 1), null);
}

async function chat(settings: ReviewSettings, model: string, prompt: string): Promise<unknown> {
  const response = await fetch(`${settings.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${settings.apiKey}`,
      // OpenCode Go requires a stable session id for routing and prompt caching,
      // and a client-specific user agent. The PR head is stable across the
      // review, critique and adjudication calls.
      "x-opencode-session": process.env["HEAD_SHA"] ?? "conductor-merge-review",
      "user-agent": "conductor-merge-referee/1.0",
    },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0 }),
    signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`reviewer ${model} returned ${response.status}: ${body.slice(0, 300)}`);
  }
  const body = parseJson<unknown>(await response.text(), null);
  const bodyRecord = asRecord(body);
  if (!bodyRecord) throw new Error("reviewer response is not a JSON object");
  const choices = bodyRecord["choices"];
  if (!Array.isArray(choices) || choices.length === 0) throw new Error("reviewer response has no choices");
  const choice: unknown = choices[0];
  const choiceRecord = asRecord(choice);
  const message = asRecord(choiceRecord?.["message"]);
  if (!message) throw new Error("reviewer response has no message");
  const content = message["content"];
  if (typeof content !== "string") throw new Error("reviewer message has no text content");
  const reply = parseModelReply(content);
  if (reply === null) throw new Error("reviewer reply is not JSON");
  return reply;
}

function createMergeModel(settings: ReviewSettings): MergeModel {
  return {
    review: (prompt) => chat(settings, settings.model, prompt),
    critique: (prompt) => chat(settings, settings.model, prompt),
    adjudicate: (prompt) => chat(settings, settings.judge, prompt),
  };
}

function writeVerdict(verdict: MergeVerdict): void {
  const dir = join(process.cwd(), ".conductor");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "merge-review.json"), `${JSON.stringify(verdict, null, 2)}\n`);
}

async function runReferee(dryRun: boolean): Promise<number> {
  const repo = process.env["GITHUB_REPOSITORY"] ?? "";
  const base = process.env["BASE_SHA"] ?? "";
  const head = process.env["HEAD_SHA"] ?? "";
  if (repo.length === 0 || base.length === 0 || head.length === 0) {
    console.error("usage: GITHUB_REPOSITORY, BASE_SHA and HEAD_SHA are required");
    return 1;
  }

  const diff = gitText(["diff", `${base}...${head}`]);
  const changedPaths = linesOf(gitText(["diff", "--name-only", `${base}...${head}`]));
  const addedPaths = linesOf(gitText(["diff", "--name-only", "--diff-filter=A", `${base}...${head}`]));
  const deletedPaths = linesOf(gitText(["diff", "--name-only", "--diff-filter=D", `${base}...${head}`]));
  const checks = readChecks(repo, head);
  const changedGatePaths = changedPaths.filter((path) => GATE_PATHS.includes(path));
  const branch = process.env["GITHUB_HEAD_REF"] ?? "detached";
  const planId = branch.startsWith("conductor/") ? branch.slice("conductor/".length) : branch;
  const facts: MergeFacts = {
    planId,
    branch,
    base,
    commit: head,
    diff,
    changedPaths,
    addedPaths,
    deletedPaths,
    checks,
    conflictPaths: readConflictPaths(base, head),
    evidenceHash: sha256(`${head}:${diff}:${checks.map((check) => `${check.name}=${check.hasPassed}`).join(",")}`),
    gatePaths: changedGatePaths,
    gateWork: gateWorkDeclared(base, head, changedGatePaths),
    protectedPaths: [],
    secrets: [],
    unboundSteps: [],
  };

  if (dryRun) {
    const findings = hardFindings(facts);
    console.log(`merge referee dry run: ${findings.length} hard finding(s)`);
    for (const item of findings) console.error(`- ${item.source}/${item.reason}: ${item.detail}`);
    return findings.length === 0 ? 0 : 1;
  }

  const settings = readReviewSettings();
  if (!settings) {
    console.error("the review model is not configured: set CONDUCTOR_REVIEW_BASE_URL, API_KEY and MODELS");
    return 1;
  }

  const verdict = await reviewMergeChunks(facts, {
    now: Date.now(),
    model: createMergeModel(settings),
    modelName: settings.model,
  });
  writeVerdict(verdict);
  console.log(`merge referee: ${verdict.decision} with ${verdict.findings.length} finding(s)`);
  for (const item of verdict.findings) {
    console.error(`- ${item.source}/${item.reason}: ${item.detail}`);
  }
  return verdict.decision === "pass" ? 0 : 1;
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes("--fixture")) {
    const name = argv[argv.indexOf("--fixture") + 1];
    if (name !== "unmerged-prior") {
      console.error(`unknown fixture ${name}`);
      return 1;
    }
    const blockers = priorPlanBlockers([
      { id: "prior", branch: "conductor/prior", isMerged: false, isAbandoned: false },
    ]);
    if (blockers.length === 0) {
      console.error("the unmerged prior fixture was not refused");
      return 1;
    }
    console.error(`refused: plan ${blockers[0]} has an unmerged branch`);
    return 1;
  }
  try {
    return await runReferee(argv.includes("--dry-run"));
  } catch (error) {
    const verdict: MergeVerdict = {
      decision: "block",
      findings: [{ source: "hard", reason: "referee_error", detail: String(error) }],
      model: "referee",
      promptHash: "",
      critiqueHash: null,
      diffHash: "",
      reviewedAt: Date.now(),
    };
    writeVerdict(verdict);
    console.error(`merge referee failed: ${String(error)}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
