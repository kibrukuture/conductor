import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseTrailers } from "#src/capabilities/truth/index.ts";
import { measureMergeCaps, summarizeMergeCaps } from "#src/capabilities/truth/index.ts";
import { rows } from "#src/shared/core.ts";

const ROOT = process.env["CONDUCTOR_ROOT"]?.trim() || process.cwd();
const BRANCH = process.env["BRANCH"]?.trim() || "conductor/bootstrap-structure";
const BASE = process.env["BASE"]?.trim() || "master";
const REMOTE = process.env["REMOTE"]?.trim() || "origin";
const DB_PATH = process.env["CONDUCTOR_DB"]?.trim() || join(ROOT, ".conductor", "conductor.db");

interface Check {
  readonly name: string;
  readonly hasPassed: boolean;
  readonly detail: string;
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

function repository(): string {
  const body = ghJson(["repo", "view", "--json", "nameWithOwner"]);
  if (!isRecord(body) || typeof body["nameWithOwner"] !== "string") throw new Error("cannot read the repository name");
  return body["nameWithOwner"];
}

function checkRuns(repo: string, sha: string): Map<string, string> {
  const body = ghJson(["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100`]);
  const runs = isRecord(body) && Array.isArray(body["check_runs"]) ? body["check_runs"].filter(isRecord) : [];
  const found = new Map<string, string>();
  for (const run of runs) {
    const name = typeof run["name"] === "string" ? run["name"] : "";
    const conclusion = typeof run["conclusion"] === "string" ? run["conclusion"] : "pending";
    if (name) found.set(name, conclusion);
  }
  return found;
}

function planIdOf(branch: string): string | null {
  const log = git(["log", branch, "-n", "200", "--format=%B"]);
  if (log.code !== 0) return null;
  for (const block of log.stdout.split("\n\n")) {
    const planId = parseTrailers(block)["Conductor-Plan"];
    if (planId) return planId;
  }
  return null;
}

interface TruthRow {
  readonly event: string;
  readonly commit_sha: string | null;
}

function truthRows(planId: string): TruthRow[] {
  if (!existsSync(DB_PATH)) throw new Error(`truth database not found: ${DB_PATH}`);
  const db = new Database(DB_PATH, { readonly: true });
  try {
    const table = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'truth_events'").get();
    if (!table) throw new Error(`truth_events is missing from ${DB_PATH}; the schema predates v21`);
    const found = rows<TruthRow>(
      db
        .query(
          `SELECT event, commit_sha FROM truth_events
           WHERE event IN ('plan.landed','merge.reviewed')
             AND json_extract(payload_json, '$.planId') = ?
           ORDER BY created_at ASC`,
        )
        .all(planId),
    );
    return found;
  } finally {
    db.close();
  }
}

function main(): number {
  if (process.argv.includes("--caps-only")) return report([capsCheck()]);
  const checks: Check[] = [];
  const branchTip = git(["rev-parse", "--verify", BRANCH]);
  checks.push({
    name: "branch exists",
    hasPassed: branchTip.code === 0 && branchTip.stdout.length > 0,
    detail: branchTip.code === 0 ? `${BRANCH} at ${branchTip.stdout}` : `${BRANCH} does not exist`,
  });
  if (branchTip.code !== 0) {
    report(checks);
    return 1;
  }

  const fetched = git(["fetch", "--quiet", REMOTE, BASE]);
  checks.push({
    name: "remote base fetched",
    hasPassed: fetched.code === 0,
    detail: fetched.code === 0 ? `${REMOTE}/${BASE}` : fetched.stderr,
  });

  checks.push(capsCheck(`${REMOTE}/${BASE}`));

  const remoteBase = git(["rev-parse", "--verify", `${REMOTE}/${BASE}`]);
  const ancestor = git(["merge-base", "--is-ancestor", branchTip.stdout, `${REMOTE}/${BASE}`]);
  checks.push({
    name: "branch is landed",
    hasPassed: ancestor.code === 0,
    detail:
      ancestor.code === 0
        ? `${branchTip.stdout} is an ancestor of ${REMOTE}/${BASE}`
        : `${branchTip.stdout} is not an ancestor of ${REMOTE}/${BASE}; land it through the merge gate first`,
  });

  const localBase = git(["rev-parse", "--verify", BASE]);
  const equal = localBase.code === 0 && remoteBase.code === 0 && localBase.stdout === remoteBase.stdout;
  checks.push({
    name: "local and remote base are equal",
    hasPassed: equal,
    detail: equal ? `${BASE} = ${REMOTE}/${BASE} = ${localBase.stdout}` : `${BASE}=${localBase.stdout} ${REMOTE}/${BASE}=${remoteBase.stdout}`,
  });

  try {
    const repo = repository();
    const runs = checkRuns(repo, branchTip.stdout);
    const required = ["gate", "ai-merge-review"];
    const missing = required.filter((name) => runs.get(name) !== "success");
    checks.push({
      name: "required checks are green on the tip",
      hasPassed: missing.length === 0,
      detail:
        missing.length === 0
          ? required.map((name) => `${name}=success`).join(", ")
          : required.map((name) => `${name}=${runs.get(name) ?? "missing"}`).join(", "),
    });
  } catch (error) {
    checks.push({ name: "required checks are green on the tip", hasPassed: false, detail: String(error) });
  }

  const planId = planIdOf(BRANCH);
  checks.push({
    name: "plan id is recorded",
    hasPassed: planId !== null,
    detail: planId ?? `no Conductor-Plan trailer on ${BRANCH}`,
  });

  if (planId) {
    try {
      const events = truthRows(planId);
      const landed = events.filter((entry) => entry.event === "plan.landed");
      const reviewed = events.filter((entry) => entry.event === "merge.reviewed");
      checks.push({
        name: "plan.landed exists",
        hasPassed: landed.length > 0,
        detail: landed.length > 0 ? `commit ${landed[landed.length - 1]?.commit_sha ?? "unknown"}` : "no plan.landed event",
      });
      checks.push({
        name: "merge.reviewed exists",
        hasPassed: reviewed.length > 0,
        detail: reviewed.length > 0 ? `${reviewed.length} review event(s)` : "no merge.reviewed event",
      });
    } catch (error) {
      checks.push({ name: "truth events exist", hasPassed: false, detail: String(error) });
    }
  }

  return report(checks);
}

function capsCheck(baseRef = BASE): Check {
  try {
    const measurement = measureMergeCaps({ root: ROOT, branchName: BRANCH, baseRef, now: Date.now() });
    return {
      name: "merge caps",
      hasPassed: measurement.report.level !== "hard",
      detail: summarizeMergeCaps(measurement.report),
    };
  } catch (error) {
    return { name: "merge caps", hasPassed: false, detail: String(error) };
  }
}

function report(checks: readonly Check[]): number {  for (const check of checks) {
    console.log(`${check.hasPassed ? "ok" : "FAIL"} ${check.name}: ${check.detail}`);
  }
  const failed = checks.filter((check) => !check.hasPassed).length;
  console.log(failed === 0 ? "landing verified" : `landing not verified: ${failed} check(s) failed`);
  return failed === 0 ? 0 : 1;
}

process.exit(main());
