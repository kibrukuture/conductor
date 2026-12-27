import { z } from "zod";
import {
  assertRepository,
  ExternalCommandError,
  runExternal,
  runExternalSync,
} from "#src/capabilities/truth/adapters/external-command.ts";
import { bringBase } from "#src/capabilities/truth/application/finish/bring-base.ts";
import type {
  BroughtBase,
  FinishGateDetail,
  FinishPullRequestPort,
  FinishRepo,
  MergedPullRequest,
  OpenPullRequest,
} from "#src/capabilities/truth/domain/finish.ts";
import { ConductorError, messageOf } from "#src/shared/core.ts";
import { GIT_SETTINGS } from "#src/shared/git.ts";

const GIT_TIMEOUT_MS = 10_000;
const GH_TIMEOUT_MS = 20_000;
const ensuredRoots = new Set<string>();

/** One cheap repository check per root; a non-repo fails before any gh call. */
function ensureRepository(root: string): void {
  if (ensuredRoots.has(root)) return;
  assertRepository(root, GIT_TIMEOUT_MS);
  ensuredRoots.add(root);
}

function git(root: string, args: readonly string[]): { code: number; stdout: string } {
  ensureRepository(root);
  const full = [...GIT_SETTINGS, "-C", root, ...args];
  const outcome = runExternalSync("git", full, { timeoutMs: GIT_TIMEOUT_MS });
  if (outcome.timedOut) throw new ExternalCommandError("git", full, "timeout", `killed after ${GIT_TIMEOUT_MS}ms`);
  return { code: outcome.code, stdout: outcome.stdout.trim() };
}

function gh(root: string, args: readonly string[]): string {
  ensureRepository(root);
  return runExternal("gh", args, { cwd: root, timeoutMs: GH_TIMEOUT_MS });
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
const PR_JSON = z.object({ statusCheckRollup: z.array(CHECK).default([]), updatedAt: z.string().optional() });
const MERGE_WAYS = z.object({
  mergeCommitAllowed: z.boolean(),
  squashMergeAllowed: z.boolean(),
  rebaseMergeAllowed: z.boolean(),
});
/** The end of a log is where it says what failed. */
const LOG_CHARS = 12_000;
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

/** How long a pull request gets to show its checks before none are expected. */
export const CHECKS_APPEAR_MS = 2 * 60_000;

const PASSED_CONCLUSION_SET = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

export interface PullRequestChecks {
  readonly checks: readonly z.infer<typeof CHECK>[];
  /** When the pull request last moved, or null when the provider did not say. */
  readonly updatedAt: number | null;
}

/**
 * The gate of a pull request. A check named `gate` decides when there is one.
 * Other projects name their checks differently or have none, so there every
 * check must pass, and no check at all means Conductor's own final check, which
 * already passed, is the gate. Checks take a moment to appear after a push, so
 * neither answer counts until CHECKS_APPEAR_MS have gone by.
 */
export function pullRequestGate(input: PullRequestChecks, now: number): "pending" | "success" | "failure" {
  const namedChecks = input.checks.filter(isNamedGate);
  if (namedChecks.length > 0) return gateStatus(namedChecks);
  const status = gateStatus(
    input.checks.map((entry) =>
      PASSED_CONCLUSION_SET.has(entry.conclusion ?? "") ? { ...entry, conclusion: "SUCCESS" } : entry,
    ),
  );
  if (status === "failure") return "failure";
  const isSettled = input.updatedAt !== null && now - input.updatedAt >= CHECKS_APPEAR_MS;
  if (!isSettled) return "pending";
  return input.checks.length === 0 ? "success" : status;
}

function isNamedGate(entry: z.infer<typeof CHECK>): boolean {
  return (
    entry.name === "gate" ||
    entry.context === "gate" ||
    (typeof entry.name === "string" && entry.name.endsWith("/gate"))
  );
}

/** The real pull request surface: gh for the PR and its gate, git for refs. */
export class GitHubPullRequestPort implements FinishPullRequestPort {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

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
    return Promise.resolve(pullRequestGate(this.checksOf(prNumber), Date.now()));
  }

  gateDetail(prNumber: number): Promise<FinishGateDetail | null> {
    const pullRequestChecks = this.checksOf(prNumber);
    const first = pullRequestChecks.checks.find(isNamedGate) ?? pullRequestChecks.checks[0];
    if (!first) return Promise.resolve(null);
    const startedAt = first.startedAt ? Date.parse(first.startedAt) : Number.NaN;
    return Promise.resolve({
      status: pullRequestGate(pullRequestChecks, Date.now()),
      runUrl: first.detailsUrl ?? null,
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
    });
  }

  private checksOf(prNumber: number): PullRequestChecks {
    const pullJson = decoded(
      gh(this.root, ["pr", "view", String(prNumber), "--json", "statusCheckRollup,updatedAt"]),
      PR_JSON,
    );
    const updatedAt = Date.parse(pullJson.updatedAt ?? "");
    return { checks: pullJson.statusCheckRollup, updatedAt: Number.isFinite(updatedAt) ? updatedAt : null };
  }

  gateLog(prNumber: number): Promise<string> {
    const failed = this.checksOf(prNumber).checks.filter((entry) => gateStatus([entry]) === "failure");
    const runIds = new Set(failed.flatMap((entry) => /\/actions\/runs\/(\d+)/.exec(entry.detailsUrl ?? "")?.[1] ?? []));
    const names = failed.map(
      (entry) => `Failed: ${entry.name ?? entry.context ?? "a check"} ${entry.detailsUrl ?? ""}`,
    );
    const logs = [...runIds].map((id) => {
      try {
        return gh(this.root, ["run", "view", id, "--log-failed"]).slice(-LOG_CHARS);
      } catch (error) {
        return `The log of run ${id} could not be read: ${messageOf(error)}`;
      }
    });
    return Promise.resolve([...names, ...logs].join("\n"));
  }

  /** A repository may allow only some ways to merge. A merge commit keeps each step, so it comes first. */
  private mergeFlag(): string {
    const allowed = decoded(
      gh(this.root, ["repo", "view", "--json", "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed"]),
      MERGE_WAYS,
    );
    if (allowed.mergeCommitAllowed) return "--merge";
    return allowed.squashMergeAllowed ? "--squash" : "--rebase";
  }

  async merge(prNumber: number, headSha: string): Promise<string> {
    gh(this.root, ["pr", "merge", String(prNumber), this.mergeFlag(), "--match-head-commit", headSha]);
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
    const remoteRef = git(this.root, ["ls-remote", "--heads", "origin", branch]);
    if (remoteRef.code === 0 && remoteRef.stdout.trim() === "") return Promise.resolve();
    throw new ConductorError("internal", `cannot delete origin/${branch}`);
  }
}

/** The local ref surface finish needs. */
export class GitPlanRepo implements FinishRepo {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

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

  bringBase(branch: string, base: string): BroughtBase {
    const baseCommit = this.baseCommit(base);
    return baseCommit ? bringBase(this.root, branch, baseCommit, base) : { kind: "current" };
  }

  baseCommit(base: string): string | null {
    const outcome = git(this.root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`]);
    return outcome.code === 0 && outcome.stdout ? outcome.stdout : null;
  }

  localBranchExists(branch: string): boolean {
    return this.branchHead(branch) !== null;
  }

  originBranchExists(branch: string): boolean {
    const outcome = git(this.root, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
    return outcome.code === 0 && outcome.stdout.length > 0;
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
