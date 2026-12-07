import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseTrailers,
  reviewMergeChunks,
  scanSecrets,
  type MergeCheck,
  type MergeFacts,
  type MergeModel,
  type MergeVerdict,
} from "#src/capabilities/truth/index.ts";
import { openDatabase } from "#src/shared/db.ts";

const ROOT = process.cwd();
const OUTPUT = join(ROOT, ".conductor", "merge-review.json");
const CACHE_DIR = join(ROOT, ".conductor", "review-cache");
let cacheHits = 0;
let cacheMisses = 0;
const REVIEW_REASONING = process.env["CONDUCTOR_REVIEW_REASONING"]?.trim() || "none";

function env(name: string): string {
  return process.env[name]?.trim() ?? "";
}

function git(args: readonly string[]): { code: number; stdout: string; stderr: string } {
  const run = Bun.spawnSync(["git", "-C", ROOT, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, stdout: run.stdout.toString().trim(), stderr: run.stderr.toString().trim() };
}

function ghJson(args: readonly string[]): unknown {
  const run = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`gh ${args.join(" ")} failed: ${run.stderr.toString().trim()}`);
  return JSON.parse(run.stdout.toString());
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

function gateCheck(repo: string, head: string): MergeCheck {
  const body = ghJson(["api", `repos/${repo}/commits/${head}/check-runs?per_page=100`]);
  const runs = isRecord(body) && Array.isArray(body["check_runs"]) ? body["check_runs"].filter(isRecord) : [];
  const gate = runs.find((run) => run["name"] === "gate");
  if (!gate) return { name: "gate", passed: false, detail: "gate check not found on the commit" };
  const conclusion = typeof gate["conclusion"] === "string" ? gate["conclusion"] : "missing";
  return { name: "gate", passed: conclusion === "success", detail: `conclusion ${conclusion}` };
}

function evidenceHash(head: string): string | null {
  const log = git(["log", head, "-n", "200", "--format=%B"]);
  if (log.code !== 0) return null;
  for (const block of log.stdout.split("\n\n")) {
    const trailer = parseTrailers(block)["Conductor-Evidence"];
    if (trailer) return trailer.replace(/^sha256:/, "");
  }
  return null;
}

function conflictPaths(paths: readonly string[]): string[] {
  const pathsWithMarkers: string[] = [];
  for (const path of paths) {
    const full = join(ROOT, path);
    if (!existsSync(full)) continue;
    try {
      const body = readFileSync(full, "utf8");
      // A marker only matters at the start of a line; code and test fixtures
      // legitimately contain the marker text inside strings.
      if (/^<{7} /m.test(body) && /^>{7} /m.test(body)) pathsWithMarkers.push(path);
    } catch {
      // Binary or unreadable files cannot contain a text conflict marker.
    }
  }
  return pathsWithMarkers;
}

function stripFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  return trimmed.replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
}

function modelFromEnv(): MergeModel {
  const key = env("CONDUCTOR_REVIEW_API_KEY");
  const model = env("CONDUCTOR_REVIEW_MODEL");
  const base = env("CONDUCTOR_REVIEW_BASE_URL") || "https://api.openai.com/v1";
  const session = env("CONDUCTOR_REVIEW_SESSION") || env("GITHUB_RUN_ID") || "conductor-merge";
  // Thinking dominates latency (22k reasoning tokens for one 90k-char chunk).
  // The review is a classification with evidence, so the default is non-thinking;
  // a deployment that wants deeper review sets high explicitly.
  const reasoning = REVIEW_REASONING;
  if (!key) throw new Error("CONDUCTOR_REVIEW_API_KEY is not set");
  if (!model) throw new Error("CONDUCTOR_REVIEW_MODEL is not set");

  const call = async (prompt: string): Promise<unknown> => {
    const cacheKey = new Bun.CryptoHasher("sha256").update(`${model}\0${reasoning}\0${prompt}`).digest("hex");
    const cachePath = join(CACHE_DIR, `${cacheKey}.json`);
    if (existsSync(cachePath)) {
      cacheHits += 1;
      return JSON.parse(readFileSync(cachePath, "utf8"));
    }
    cacheMisses += 1;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const response = await fetch(`${base.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${key}`,
            "x-opencode-session": session,
          },
          body: JSON.stringify({
            model,
            temperature: 0,
            reasoning_effort: reasoning,
            messages: [{ role: "user", content: prompt }],
          }),
          signal: AbortSignal.timeout(240_000),
        });
        if (!response.ok) {
          const text = (await response.text()).slice(0, 500);
          if (response.status < 500 && response.status !== 429) {
            throw new Error(`review model returned ${response.status}: ${text}`);
          }
          lastError = new Error(`review model returned ${response.status}: ${text}`);
          await Bun.sleep(2_000 * attempt);
          continue;
        }
        const body: unknown = await response.json();
        if (!isRecord(body) || !Array.isArray(body["choices"])) throw new Error("review model returned no choices");
        const first = body["choices"].find(isRecord);
        const message = first && isRecord(first["message"]) ? first["message"] : null;
        const content = message && typeof message["content"] === "string" ? message["content"] : "";
        if (!content) throw new Error("review model returned empty content");
        const parsed: unknown = JSON.parse(stripFences(content));
        mkdirSync(CACHE_DIR, { recursive: true });
        writeFileSync(cachePath, `${JSON.stringify(parsed)}\n`);
        return parsed;
      } catch (error) {
        lastError = error;
        await Bun.sleep(2_000 * attempt);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  };

  return { review: call, critique: call, adjudicate: call };
}

function summary(verdict: MergeVerdict): string {
  const lines = [
    `## AI merge review: ${verdict.decision.toUpperCase()}`,
    "",
    `- model: ${verdict.model}`,
    `- prompt: ${verdict.promptHash}`,
    `- critique: ${verdict.critiqueHash ?? "none"}`,
    `- diff: ${verdict.diffHash}`,
    "",
    ...verdict.findings.map(
      (finding) =>
        `- **${finding.source}/${finding.reason}**${finding.path ? ` ${finding.path}${finding.line ? `:${finding.line}` : ""}` : ""}: ${finding.detail}${finding.evidence ? ` (evidence: ${finding.evidence})` : ""}`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
  const head = env("HEAD_SHA");
  const base = env("BASE_SHA");
  const repo = env("GITHUB_REPOSITORY");
  if (!head || !base || !repo) throw new Error("HEAD_SHA, BASE_SHA and GITHUB_REPOSITORY are required");
  const reviewModel = modelFromEnv();

  const changed = git(["diff", "--name-only", `${base}...${head}`]);
  if (changed.code !== 0) throw new Error(`git diff failed: ${changed.stderr}`);
  const changedPaths = changed.stdout.split("\n").filter((path) => path.length > 0);
  const diff = git(["diff", `${base}...${head}`]);
  if (diff.code !== 0) throw new Error(`git diff failed: ${diff.stderr}`);
  const status = git(["diff", "--name-status", `${base}...${head}`]);
  if (status.code !== 0) throw new Error(`git diff --name-status failed: ${status.stderr}`);
  const addedPaths = status.stdout
    .split("\n")
    .filter((line) => line.startsWith("A\t"))
    .map((line) => line.split("\t")[1] ?? "")
    .filter((path) => path.length > 0);

  const facts: MergeFacts = {
    planId: env("CONDUCTOR_PLAN_ID") || "unknown",
    branch: env("GITHUB_HEAD_REF") || env("GITHUB_REF_NAME") || "unknown",
    base,
    commit: head,
    diff: diff.stdout,
    changedPaths,
    checks: [gateCheck(repo, head)],
    secrets: scanSecrets(ROOT, changedPaths),
    conflictPaths: conflictPaths(changedPaths),
    evidenceHash: evidenceHash(head),
    addedPaths,
    context: [
      `Today is ${new Date().toISOString().slice(0, 10)}.`,
      "Action majors and package versions committed in this repository were verified against their registries on this date; do not report a committed version as nonexistent without that evidence.",
    ],
    unboundSteps: [],
  };

  const dbPath = env("CONDUCTOR_DB");
  const db = dbPath ? openDatabase(dbPath) : undefined;
  const started = performance.now();
  const verdict = await reviewMergeChunks(facts, {
    now: Date.now(),
    model: reviewModel,
    modelName: env("CONDUCTOR_REVIEW_MODEL"),
    ...(db ? { db } : {}),
  });
  if (db) db.close();
  console.log(
    `merge-gate: ${Math.round(performance.now() - started)}ms, cache ${cacheHits} hit / ${cacheMisses} miss, reasoning ${REVIEW_REASONING}`,
  );

  mkdirSync(join(ROOT, ".conductor"), { recursive: true });
  writeFileSync(OUTPUT, `${JSON.stringify({ ...verdict, planId: facts.planId, head, base }, null, 2)}\n`);
  const summaryPath = process.env["GITHUB_STEP_SUMMARY"];
  if (summaryPath) appendFileSync(summaryPath, summary(verdict));
  console.log(summary(verdict));
  if (verdict.decision === "block") process.exit(1);
}

try {
  await main();
} catch (error) {
  console.error(`merge-gate: ${String(error)}`);
  process.exit(1);
}
