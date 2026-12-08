import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CheckFacts,
  MergePort,
  MergeProtection,
  PullRequestFacts,
} from "#src/capabilities/truth/application/auto-merge.ts";

interface GhResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function gh(args: readonly string[]): Promise<GhResult> {
  const child = Bun.spawn(["gh", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

async function ghJson(args: readonly string[]): Promise<unknown> {
  const run = await gh(args);
  if (run.code !== 0) throw new Error(`gh ${args.join(" ")} failed: ${run.stderr.trim()}`);
  return JSON.parse(run.stdout);
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

function prFacts(input: unknown): PullRequestFacts | null {
  if (!isRecord(input)) return null;
  const number = input["number"];
  const url = input["url"];
  const headCommit = input["headRefOid"];
  const state = input["state"];
  if (typeof number !== "number" || typeof url !== "string" || typeof headCommit !== "string") return null;
  if (state === "OPEN" || state === "open") return { number, url, headSha: headCommit, state: "open" };
  if (state === "MERGED" || state === "merged") return { number, url, headSha: headCommit, state: "merged" };
  return { number, url, headSha: headCommit, state: "closed" };
}

export interface GitHubMergePortOptions {
  readonly repo: string;
  readonly base: string;
  readonly root: string;
  readonly workflow?: string;
}

/** GitHub adapter for the merge decision engine. */
export class GitHubMergePort implements MergePort {
  private readonly repo: string;
  private readonly base: string;
  private readonly root: string;
  private readonly workflowName: string;

  constructor(options: GitHubMergePortOptions) {
    this.repo = options.repo;
    this.base = options.base;
    this.root = options.root;
    this.workflowName = options.workflow ?? "ci.yml";
  }

  async protection(): Promise<MergeProtection> {
    const repo = await ghJson(["api", `repos/${this.repo}`]);
    const rules = await ghJson(["api", `repos/${this.repo}/rules/branches/${this.base}`]);
    const ruleTypes = Array.isArray(rules)
      ? rules.filter(isRecord).map((rule) => (typeof rule["type"] === "string" ? rule["type"] : ""))
      : [];
    let hasAdminBypass = true;
    const rulesetList = await ghJson(["api", `repos/${this.repo}/rulesets`]);
    if (Array.isArray(rulesetList)) {
      const target = rulesetList.filter(isRecord).find((entry) => entry["name"] === "conductor-master");
      if (target && typeof target["id"] === "number") {
        const detail = await ghJson(["api", `repos/${this.repo}/rulesets/${target["id"]}`]);
        hasAdminBypass = !isRecord(detail) || detail["current_user_can_bypass"] !== "never";
      }
    }
    let queue: "github" | "serialized-cas" = ruleTypes.includes("merge_queue") ? "github" : "serialized-cas";
    const marker = join(this.root, ".github", "protection.json");
    if (existsSync(marker)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(marker, "utf8"));
        if (isRecord(parsed) && parsed["mergeQueue"] === "serialized-cas") queue = "serialized-cas";
      } catch {
        // A malformed marker leaves the rule-based decision in place.
      }
    }
    return {
      mergeQueue: queue,
      hasAdminBypass,
      squash: isRecord(repo) && repo["allow_squash_merge"] === true,
      force: !ruleTypes.includes("non_fast_forward"),
      delete: !ruleTypes.includes("deletion"),
    };
  }

  async ensurePullRequest(input: {
    head: string;
    base: string;
    title: string;
    body: string;
  }): Promise<PullRequestFacts> {
    const listed = await ghJson([
      "pr",
      "list",
      "--head",
      input.head,
      "--base",
      input.base,
      "--state",
      "all",
      "--json",
      "number,url,state,headRefOid",
    ]);
    const isExisting = Array.isArray(listed) ? listed.map(prFacts).find((entry) => entry !== null) : null;
    if (isExisting) return isExisting;
    await gh([
      "pr",
      "create",
      "--base",
      input.base,
      "--head",
      input.head,
      "--title",
      input.title,
      "--body",
      input.body,
    ]);
    const created = await ghJson([
      "pr",
      "list",
      "--head",
      input.head,
      "--base",
      input.base,
      "--state",
      "open",
      "--json",
      "number,url,state,headRefOid",
    ]);
    const pr = Array.isArray(created) ? created.map(prFacts).find((entry) => entry !== null) : null;
    if (!pr) throw new Error("the pull request was created but could not be read back");
    return pr;
  }

  async checks(input: { sha: string }): Promise<readonly CheckFacts[]> {
    const body = await ghJson(["api", `repos/${this.repo}/commits/${input.sha}/check-runs?per_page=100`]);
    if (!isRecord(body) || !Array.isArray(body["check_runs"])) return [];
    return body["check_runs"].filter(isRecord).map((run) => ({
      name: typeof run["name"] === "string" ? run["name"] : "unknown",
      conclusion: typeof run["conclusion"] === "string" ? run["conclusion"] : null,
    }));
  }

  async reviewVerdict(input: { sha: string }): Promise<unknown> {
    const runs = await ghJson([
      "run",
      "list",
      "--commit",
      input.sha,
      "--workflow",
      this.workflowName,
      "--limit",
      "1",
      "--json",
      "databaseId",
    ]);
    const run = Array.isArray(runs) ? runs.filter(isRecord)[0] : null;
    if (!run || typeof run["databaseId"] !== "number") return null;
    const reviewDir = mkdtempSync(join(tmpdir(), "conductor-merge-review-"));
    try {
      const downloadRun = await gh([
        "run",
        "download",
        String(run["databaseId"]),
        "-n",
        "ai-merge-review",
        "-D",
        reviewDir,
      ]);
      if (downloadRun.code !== 0) return null;
      const path = join(reviewDir, "merge-review.json");
      if (!existsSync(path)) return null;
      return JSON.parse(readFileSync(path, "utf8"));
    } finally {
      rmSync(reviewDir, { recursive: true, force: true });
    }
  }

  async enqueue(input: { number: number }): Promise<{ queueId: string }> {
    const pr = await ghJson(["pr", "view", String(input.number), "--json", "id"]);
    const id = isRecord(pr) && typeof pr["id"] === "string" ? pr["id"] : "";
    if (!id) throw new Error(`cannot read the node id of pull request ${input.number}`);
    const body = await ghJson([
      "api",
      "graphql",
      "-f",
      "query=mutation($id: ID!) { enqueuePullRequest(input: {pullRequestId: $id}) { mergeQueueEntry { id position } } }",
      "-f",
      `id=${id}`,
    ]);
    const payload = isRecord(body) && isRecord(body["data"]) ? body["data"] : null;
    const entry =
      payload && isRecord(payload["enqueuePullRequest"]) ? payload["enqueuePullRequest"]["mergeQueueEntry"] : null;
    if (!isRecord(entry) || typeof entry["id"] !== "string") throw new Error("the merge queue returned no entry");
    return { queueId: entry["id"] };
  }

  async close(input: { number: number; comment: string }): Promise<void> {
    await gh(["pr", "close", String(input.number), "--comment", input.comment]);
  }
}
