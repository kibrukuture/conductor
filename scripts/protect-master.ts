import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = "kibrukuture/conductor";
const BRANCH = "master";
const RULESET = "conductor-master";
const CHECKS = ["gate", "ai-merge-review"];

interface Finding {
  readonly ok: boolean;
  readonly detail: string;
}

interface ApiResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function check(ok: boolean, detail: string): Finding {
  return { ok, detail };
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

function isStringArray(input: unknown): input is string[] {
  return Array.isArray(input) && input.every((entry) => typeof entry === "string");
}

async function gh(args: readonly string[]): Promise<ApiResult> {
  const child = Bun.spawn(["gh", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

async function ghJson(args: readonly string[]): Promise<unknown> {
  const outcome = await gh(args);
  if (outcome.code !== 0) {
    throw new Error(`gh ${args.join(" ")} failed: ${outcome.stderr.trim() || `exit ${outcome.code}`}`);
  }
  const parsed: unknown = JSON.parse(outcome.stdout);
  return parsed;
}

async function ghWrite(method: string, path: string, body: unknown): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "conductor-protect-"));
  const file = join(dir, "body.json");
  try {
    writeFileSync(file, JSON.stringify(body));
    const outcome = await gh(["api", "--method", method, path, "--input", file]);
    if (outcome.code !== 0) {
      throw new Error(`gh api ${method} ${path} failed: ${outcome.stderr.trim() || `exit ${outcome.code}`}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function ruleOf(rules: readonly Record<string, unknown>[], type: string): Record<string, unknown> | null {
  return rules.find((rule) => rule["type"] === type) ?? null;
}

function parametersOf(rule: Record<string, unknown> | null): Record<string, unknown> {
  if (!rule) return {};
  const params = rule["parameters"];
  return isRecord(params) ? params : {};
}

function contextNames(parameters: Record<string, unknown>): string[] {
  const entries = parameters["required_status_checks"];
  if (!Array.isArray(entries)) return [];
  return entries
    .filter(isRecord)
    .map((entry) => (typeof entry["context"] === "string" ? entry["context"] : ""))
    .filter((entry) => entry.length > 0)
    .sort();
}

function queueMode(): "github" | "serialized-cas" {
  const path = join(process.cwd(), ".github", "protection.json");
  if (!existsSync(path)) return "github";
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isRecord(parsed) && parsed["mergeQueue"] === "serialized-cas") return "serialized-cas";
  } catch {
    // A malformed marker is treated as no marker, so the check fails.
  }
  return "github";
}

function desiredRuleset(): Record<string, unknown> {
  const mode = queueMode();
  return {
    name: RULESET,
    target: "branch",
    enforcement: "active",
    bypass_actors: [],
    conditions: { ref_name: { include: [`refs/heads/${BRANCH}`], exclude: [] } },
    rules: [
      { type: "deletion" },
      { type: "non_fast_forward" },
      {
        type: "pull_request",
        parameters: {
          allowed_merge_methods: ["merge", "rebase"],
          dismiss_stale_reviews_on_push: false,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_approving_review_count: 0,
          required_review_thread_resolution: false,
        },
      },
      {
        type: "required_status_checks",
        parameters: {
          do_not_enforce_on_create: false,
          strict_required_status_checks_policy: true,
          required_status_checks: CHECKS.map((context) => ({ context })),
        },
      },
      ...(mode === "github"
        ? [
            {
              type: "merge_queue",
              parameters: {
                check_response_timeout_minutes: 30,
                grouping_strategy: "ALLGREEN",
                max_entries_to_build: 5,
                max_entries_to_merge: 5,
                merge_method: "MERGE",
                min_entries_to_merge: 1,
                min_entries_to_merge_wait_minutes: 5,
              },
            },
          ]
        : []),
    ],
  };
}

function findRuleset(list: unknown, name: string): { id: number } | null {
  if (!Array.isArray(list)) return null;
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    if (entry["name"] === name && typeof entry["id"] === "number") return { id: entry["id"] };
  }
  return null;
}

function compareRuleset(ruleset: Record<string, unknown>): Finding[] {
  const findings: Finding[] = [];
  findings.push(check(ruleset["name"] === RULESET, `ruleset name ${RULESET}`));
  findings.push(check(ruleset["target"] === "branch", "ruleset targets a branch"));
  findings.push(check(ruleset["enforcement"] === "active", "ruleset is active"));
  findings.push(check(ruleset["bypass_actors"] === undefined || Array.isArray(ruleset["bypass_actors"]) && ruleset["bypass_actors"].length === 0, "no bypass actors"));

  const conditions = ruleset["conditions"];
  const refName = isRecord(conditions) && isRecord(conditions["ref_name"]) ? conditions["ref_name"] : null;
  const includes = refName ? refName["include"] : null;
  findings.push(check(isStringArray(includes) && includes.includes(`refs/heads/${BRANCH}`), `ruleset includes refs/heads/${BRANCH}`));

  const rawRules = ruleset["rules"];
  const rules = Array.isArray(rawRules) ? rawRules.filter(isRecord) : [];
  findings.push(check(ruleOf(rules, "deletion") !== null, "deletion is blocked"));
  findings.push(check(ruleOf(rules, "non_fast_forward") !== null, "force pushes are blocked"));

  const status = parametersOf(ruleOf(rules, "required_status_checks"));
  findings.push(check(contextNames(status).join(",") === [...CHECKS].sort().join(","), `required checks are ${CHECKS.join(", ")}`));
  findings.push(check(status["strict_required_status_checks_policy"] === true, "branches must be up to date"));

  const pull = parametersOf(ruleOf(rules, "pull_request"));
  const methods = pull["allowed_merge_methods"];
  findings.push(
    check(
      isStringArray(methods) && [...methods].sort().join(",") === "merge,rebase",
      "merge and rebase allowed, squash disabled",
    ),
  );

  const queue = ruleOf(rules, "merge_queue");
  if (queue) {
    const parameters = parametersOf(queue);
    findings.push(check(parameters["merge_method"] === "MERGE", "merge queue uses merge commits"));
    findings.push(check(parameters["grouping_strategy"] === "ALLGREEN", "merge queue requires all entries green"));
    findings.push(check(parameters["check_response_timeout_minutes"] === 30, "merge queue check timeout is 30 minutes"));
  } else {
    findings.push(
      check(
        queueMode() === "serialized-cas",
        "merge queue is the serialized compare-and-swap landing recorded in .github/protection.json",
      ),
    );
  }

  findings.push(check(ruleset["current_user_can_bypass"] === "never", "administrators cannot bypass"));
  return findings;
}

async function repoFacts(): Promise<{ admin: boolean; allowSquash: boolean; allowMerge: boolean; allowRebase: boolean }> {
  const repo = await ghJson(["api", `repos/${REPO}`]);
  if (!isRecord(repo)) throw new Error("repo response is not an object");
  const permissions = repo["permissions"];
  return {
    admin: isRecord(permissions) && permissions["admin"] === true,
    allowSquash: repo["allow_squash_merge"] === true,
    allowMerge: repo["allow_merge_commit"] === true,
    allowRebase: repo["allow_rebase_merge"] === true,
  };
}

async function currentRuleset(): Promise<Record<string, unknown> | null> {
  const list = await ghJson(["api", `repos/${REPO}/rulesets`]);
  const found = findRuleset(list, RULESET);
  if (!found) return null;
  const detail = await ghJson(["api", `repos/${REPO}/rulesets/${found.id}`]);
  return isRecord(detail) ? detail : null;
}

function print(findings: readonly Finding[]): boolean {
  for (const finding of findings) console.log(`${finding.ok ? "ok" : "FAIL"} ${finding.detail}`);
  return findings.every((finding) => finding.ok);
}

async function inspect(): Promise<boolean> {
  const repo = await repoFacts();
  const findings: Finding[] = [];
  findings.push(check(repo.admin, "token has admin permission"));
  findings.push(check(!repo.allowSquash, "squash merge is disabled"));
  findings.push(check(repo.allowMerge, "merge commits are enabled"));
  findings.push(check(repo.allowRebase, "rebase merge is enabled"));
  const ruleset = await currentRuleset();
  findings.push(check(ruleset !== null, `ruleset ${RULESET} exists`));
  if (!ruleset) return print(findings);
  findings.push(...compareRuleset(ruleset));
  return print(findings);
}

async function apply(): Promise<boolean> {
  const repo = await repoFacts();
  if (!repo.admin) {
    console.error(`FAIL token lacks admin permission (permissions.admin=false); use a token with repo admin on ${REPO}`);
    return false;
  }
  await ghWrite("PATCH", `repos/${REPO}`, {
    allow_squash_merge: false,
    allow_merge_commit: true,
    allow_rebase_merge: true,
  });
  const ruleset = desiredRuleset();
  const list = await ghJson(["api", `repos/${REPO}/rulesets`]);
  const found = findRuleset(list, RULESET);
  if (found) await ghWrite("PUT", `repos/${REPO}/rulesets/${found.id}`, ruleset);
  else await ghWrite("POST", `repos/${REPO}/rulesets`, ruleset);
  return inspect();
}

const mode = process.argv.includes("--apply") ? "apply" : "check";
try {
  const ok = mode === "apply" ? await apply() : await inspect();
  if (!ok) process.exit(1);
  console.log(`protect-master: ${BRANCH} is protected (${mode})`);
} catch (error) {
  console.error(`protect-master: ${String(error)}`);
  process.exit(1);
}
