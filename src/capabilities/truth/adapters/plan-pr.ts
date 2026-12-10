import { z } from "zod";
import type {
  FinishGateDetail,
  FinishPullRequestPort,
  FinishRepo,
  MergedPullRequest,
  OpenPullRequest,
} from "#src/capabilities/truth/domain/finish.ts";
import { ConductorError } from "#src/shared/core.ts";

function run(command: string, args: readonly string[], root: string): string {
  const outcome = Bun.spawnSync([command, ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) {
    throw new ConductorError(
      "internal",
      `${command} ${args.join(" ")} failed: ${outcome.stderr.toString().trim()} ${outcome.stdout.toString().trim()}`,
    );
  }
  return outcome.stdout.toString().trim();
}

function git(root: string, args: readonly string[]): { code: number; stdout: string } {
  const outcome = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: outcome.exitCode, stdout: outcome.stdout.toString().trim() };
}

function gh(root: string, args: readonly string[]): string {
  return run("gh", args, root);
}

function decoded<T>(text: string, schema: z.ZodType<T>): T {
  const raw: unknown = JSON.parse(text);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ConductorError("internal", `unexpected gh response: ${parsed.error.message}`);
  return parsed.data;
}

const PR_LIST = z.array(z.object({ number: z.number(), headRefOid: z.string(), url: z.string() }));
const MERGED_LIST = z.array(
  z.object({
    number: z.number(),
    headRefOid: z.string(),
    url: z.string(),
    mergeCommit: z.object({ oid: z.string() }).nullable(),
  }),
);
const CHECK = z.object({
  name: z.string().optional(),
  context: z.string().optional(),
  conclusion: z.string().nullable().optional(),
  state: z.string().optional(),
  detailsUrl: z.string().optional(),
  startedAt: z.string().optional(),
});
const PR_JSON = z.object({ statusCheckRollup: z.array(CHECK).default([]) });
const MERGE_JSON = z.object({ mergeCommit: z.object({ oid: z.string() }).nullable() });

function gateStatus(
  gates: readonly { conclusion?: string | null | undefined; state?: string | undefined }[],
): "pending" | "success" | "failure" {
  if (gates.length === 0) return "pending";
  if (
    gates.some(
      (entry) =>
        entry.conclusion === "FAILURE" ||
        entry.conclusion === "CANCELLED" ||
        entry.conclusion === "TIMED_OUT" ||
        entry.state === "FAILURE" ||
        entry.state === "ERROR",
    )
  ) {
    return "failure";
  }
  if (gates.every((entry) => entry.conclusion === "SUCCESS" || entry.state === "SUCCESS")) return "success";
  return "pending";
}

/** The real pull request surface: gh for the PR and its gate, git for refs. */
export class GitHubPullRequestPort implements FinishPullRequestPort {
  constructor(private readonly root: string) {}

  openOrFind(input: {
    readonly branch: string;
    readonly base: string;
    readonly headSha: string;
    readonly title: string;
    readonly body: string;
  }): Promise<OpenPullRequest> {
    const list = decoded(
      gh(this.root, ["pr", "list", "--head", input.branch, "--state", "open", "--json", "number,headRefOid,url"]),
      PR_LIST,
    );
    const existing = list[0];
    if (existing) {
      return Promise.resolve({ number: existing.number, headSha: existing.headRefOid, url: existing.url });
    }
    const url = gh(this.root, [
      "pr",
      "create",
      "--base",
      input.base,
      "--head",
      input.branch,
      "--title",
      input.title,
      "--body",
      input.body,
    ]);
    const number = Number.parseInt(url.split("/").pop() ?? "", 10);
    if (!Number.isFinite(number)) throw new ConductorError("internal", `cannot read the pull request from ${url}`);
    return Promise.resolve({ number, headSha: input.headSha, url });
  }

  findMerged(branch: string): Promise<MergedPullRequest | null> {
    const list = decoded(
      gh(this.root, [
        "pr",
        "list",
        "--head",
        branch,
        "--state",
        "merged",
        "--json",
        "number,headRefOid,mergeCommit,url",
      ]),
      MERGED_LIST,
    );
    const pullRequest = list[0];
    if (!pullRequest?.mergeCommit?.oid) return Promise.resolve(null);
    return Promise.resolve({
      commit: pullRequest.mergeCommit.oid,
      head: pullRequest.headRefOid,
      number: pullRequest.number,
      url: pullRequest.url,
    });
  }

  findOpenPr(branch: string): Promise<OpenPullRequest | null> {
    const list = decoded(
      gh(this.root, ["pr", "list", "--head", branch, "--state", "open", "--json", "number,headRefOid,url"]),
      PR_LIST,
    );
    const pullRequest = list[0];
    return Promise.resolve(
      pullRequest ? { number: pullRequest.number, headSha: pullRequest.headRefOid, url: pullRequest.url } : null,
    );
  }

  findMergedPr(branch: string): Promise<MergedPullRequest | null> {
    return this.findMerged(branch);
  }

  gateState(prNumber: number): Promise<"pending" | "success" | "failure"> {
    return Promise.resolve(gateStatus(this.gateEntries(prNumber)));
  }

  gateDetail(prNumber: number): Promise<FinishGateDetail | null> {
    const gates = this.gateEntries(prNumber);
    if (gates.length === 0) return Promise.resolve(null);
    const first = gates[0];
    const startedAt = first?.startedAt ? Date.parse(first.startedAt) : Number.NaN;
    return Promise.resolve({
      status: gateStatus(gates),
      runUrl: first?.detailsUrl ?? null,
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
    });
  }

  private gateEntries(prNumber: number) {
    const pullJson = decoded(gh(this.root, ["pr", "view", String(prNumber), "--json", "statusCheckRollup"]), PR_JSON);
    return pullJson.statusCheckRollup.filter(
      (entry) =>
        entry.name === "gate" ||
        entry.context === "gate" ||
        (typeof entry.name === "string" && entry.name.endsWith("/gate")),
    );
  }

  async merge(prNumber: number, headSha: string): Promise<string> {
    gh(this.root, ["pr", "merge", String(prNumber), "--merge", "--match-head-commit", headSha]);
    // gh can return before the merge commit is visible. Poll, rather than
    // reading once and calling a landed merge unmerged.
    for (let attempt = 0; attempt < 40; attempt++) {
      const mergeCommit = decoded(gh(this.root, ["pr", "view", String(prNumber), "--json", "mergeCommit"]), MERGE_JSON);
      const mergeCommitId = mergeCommit.mergeCommit?.oid ?? "";
      if (mergeCommitId) return mergeCommitId;
      await Bun.sleep(500);
    }
    throw new ConductorError("internal", `pull request ${prNumber} has no merge commit`);
  }

  deleteBranch(branch: string): Promise<void> {
    const remoteRun = git(this.root, ["push", "origin", "--delete", branch]);
    if (remoteRun.code === 0) return Promise.resolve();
    // A merge may have deleted the branch already. Deleting an absent branch is
    // the same outcome as deleting a present one, so it is not a failure.
    const remaining = git(this.root, ["ls-remote", "--heads", "origin", branch]);
    if (remaining.code === 0 && remaining.stdout.trim() === "") return Promise.resolve();
    throw new ConductorError("internal", `cannot delete origin/${branch}`);
  }
}

/** The local ref surface finish needs. */
export class GitPlanRepo implements FinishRepo {
  constructor(private readonly root: string) {}

  fetch(): void {
    const fetchRun = git(this.root, ["fetch", "origin"]);
    if (fetchRun.code !== 0) throw new ConductorError("internal", "cannot fetch origin");
  }

  pushBranch(branch: string): void {
    const pushRun = git(this.root, ["push", "-u", "origin", branch]);
    if (pushRun.code !== 0) throw new ConductorError("internal", `cannot push ${branch}`);
  }

  branchHead(branch: string): string | null {
    const outcome = git(this.root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return outcome.code === 0 && outcome.stdout ? outcome.stdout : null;
  }

  localBranchExists(branch: string): boolean {
    return this.branchHead(branch) !== null;
  }

  originBranchExists(branch: string): boolean {
    const output = run("git", ["ls-remote", "--heads", "origin", `refs/heads/${branch}`], this.root);
    return output.length > 0;
  }

  isAncestor(commit: string, base: string): boolean {
    return git(this.root, ["merge-base", "--is-ancestor", commit, base]).code === 0;
  }

  syncBase(base = "master"): void {
    const headRun = git(this.root, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (headRun.code !== 0) throw new ConductorError("internal", `cannot read HEAD in ${this.root}`);
    if (headRun.stdout === base) {
      const statusRun = git(this.root, ["status", "--porcelain"]);
      if (statusRun.stdout)
        throw new ConductorError("internal", `cannot fast-forward ${base}: the working tree is dirty`);
      const mergeRun = git(this.root, ["merge", "--ff-only", `origin/${base}`]);
      if (mergeRun.code !== 0) {
        throw new ConductorError("internal", `cannot fast-forward ${base} to origin/${base}`);
      }
      return;
    }
    const syncRun = git(this.root, ["fetch", ".", `origin/${base}:refs/heads/${base}`]);
    if (syncRun.code !== 0) {
      throw new ConductorError("internal", `cannot update ${base} from origin/${base}`);
    }
  }

  deleteLocal(branch: string, base = "master"): void {
    const current = git(this.root, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (current.code === 0 && current.stdout === branch) {
      const checkoutRun = git(this.root, ["checkout", base]);
      if (checkoutRun.code !== 0) {
        throw new ConductorError("internal", `cannot check out ${base} before deleting ${branch}`);
      }
    }
    const deleteRun = git(this.root, ["branch", "-D", branch]);
    if (deleteRun.code !== 0) {
      const exists = git(this.root, ["rev-parse", "--verify", `refs/heads/${branch}`]);
      if (exists.code !== 0) return;
      throw new ConductorError("internal", `cannot delete local branch ${branch}`);
    }
  }
}
