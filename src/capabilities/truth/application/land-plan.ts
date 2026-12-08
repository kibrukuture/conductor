import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { planBranch } from "#src/capabilities/truth/application/commit-graph.ts";
import { measureMergeCaps, summarizeMergeCaps } from "#src/capabilities/truth/application/merge-caps.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { MERGE_CAPS_POLICY } from "#src/capabilities/truth/domain/merge-caps.ts";
import { row as rowOf, rows as rowsOf, ulid } from "#src/shared/core.ts";

export interface LandRequest {
  readonly root: string;
  readonly planId: string;
  readonly branch: string;
  /** Target branch, short name. Defaults to master. */
  readonly target?: string;
  /** Remote, default origin. */
  readonly remote?: string;
  /** The command that must pass on the rebased tree. */
  readonly gateCommand?: string;
  readonly gateTimeoutMs?: number;
  /** Recorded base; defaults to the earliest run base for this plan. */
  readonly baseCommit?: string;
  readonly force?: boolean;
  readonly delete?: boolean;
  readonly now: number;
  readonly db: Database;
}

export type LandFailure =
  | "force"
  | "delete"
  | "not_repo"
  | "not_found"
  | "plan_not_done"
  | "incomplete"
  | "branch_missing"
  | "foreign_branch"
  | "merge_caps"
  | "base_not_ancestor"
  | "target_checked_out"
  | "moved"
  | "conflict"
  | "gate_failed"
  | "remote"
  | "schema"
  | "push_failed"
  | "internal";

export type LandOutcome =
  | {
      readonly landed: true;
      readonly commit: string;
      readonly previous: string;
      readonly target: string;
      readonly remote: string;
      readonly branch: string;
      readonly gateExitCode: 0;
    }
  | { readonly landed: false; readonly kind: LandFailure; readonly reason: string; readonly detail?: string };

interface GitRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface PlanFacts {
  readonly id: string;
  readonly status: string;
  readonly branch: string | null;
  readonly base_commit: string | null;
}

interface StepFacts {
  readonly key: string;
  readonly status: string;
}

interface WorktreeEntry {
  readonly path: string;
  readonly branch: string | null;
}

function failure(kind: LandFailure, reason: string, detail?: string): LandOutcome {
  return detail === undefined ? { landed: false, kind, reason } : { landed: false, kind, reason, detail };
}

function git(root: string, args: readonly string[]): GitRun {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, stdout: run.stdout.toString().trim(), stderr: run.stderr.toString().trim() };
}

function gitText(root: string, args: readonly string[]): string | null {
  const run = git(root, args);
  return run.code === 0 ? run.stdout : null;
}

function worktreeEntries(root: string): WorktreeEntry[] {
  const text = gitText(root, ["worktree", "list", "--porcelain"]) ?? "";
  const entries: WorktreeEntry[] = [];
  for (const block of text.split("\n\n")) {
    const lines = block.split("\n").filter((line) => line.length > 0);
    const pathLine = lines.find((line) => line.startsWith("worktree "));
    if (!pathLine) continue;
    const branchLine = lines.find((line) => line.startsWith("branch "));
    entries.push({
      path: pathLine.slice("worktree ".length),
      branch: branchLine ? branchLine.slice("branch ".length) : null,
    });
  }
  return entries;
}

function shortRef(ref: string): string {
  return ref.replace(/^refs\/heads\//, "").replace(/^refs\/remotes\/[^/]+\//, "");
}

function remoteTarget(remoteName: string, target: string): string {
  return `refs/remotes/${remoteName}/${target}`;
}

interface GateOutcome {
  readonly code: number | null;
  readonly output: string;
  readonly hasTimedOut: boolean;
  readonly durationMs: number;
}

async function runGate(command: string, cwd: string, timeoutMs: number): Promise<GateOutcome> {
  const started = performance.now();
  const child = Bun.spawn(["/bin/sh", "-c", command], { cwd, stdout: "pipe", stderr: "pipe" });
  let hasTimedOut = false;
  const timer = setTimeout(() => {
    hasTimedOut = true;
    child.kill();
  }, timeoutMs);
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  clearTimeout(timer);
  return {
    code: hasTimedOut ? null : code,
    output: `${stdout}\n${stderr}`.slice(-4000),
    hasTimedOut,
    durationMs: Math.round(performance.now() - started),
  };
}

function linkModules(root: string, worktree: string): void {
  for (const relative of ["node_modules", "tools/typecheck/node_modules"]) {
    const source = join(root, relative);
    if (!existsSync(source)) continue;
    try {
      symlinkSync(source, join(worktree, relative), "dir");
    } catch {
      // A missing link surfaces as a gate failure, which is already named.
    }
  }
}

function removeWorktree(root: string, worktree: string, landingRef: string): void {
  git(root, ["worktree", "remove", "--force", worktree]);
  if (gitText(root, ["rev-parse", "--verify", `refs/heads/${landingRef}`])) {
    git(root, ["branch", "-D", landingRef]);
  }
  rmSync(worktree, { recursive: true, force: true });
  git(root, ["worktree", "prune"]);
}

/**
 * Lands one complete plan. The only write is a compare-and-swap target ref
 * move followed by a non-force push. Any failed check leaves both untouched.
 */
export async function landPlan(request: LandRequest): Promise<LandOutcome> {
  if (request.force) return failure("force", "force pushes are never allowed");
  if (request.delete) return failure("delete", "branch deletion is never allowed");

  if (gitText(request.root, ["rev-parse", "--is-inside-work-tree"]) !== "true") {
    return failure("not_repo", `${request.root} is not a git work tree`);
  }

  const migration = rowOf<{ version: number }>(
    request.db.query("SELECT MAX(version) AS version FROM schema_migrations").get(),
  );
  if (!migration || migration.version < 23) {
    return failure(
      "schema",
      `database schema is at ${migration?.version ?? "unknown"}, landing needs 23`,
      "restart the daemon to apply migrations before landing",
    );
  }

  const planFieldList =
    migration.version >= 24 ? "id, status, branch, base_commit" : "id, status, NULL AS branch, NULL AS base_commit";
  const plan = rowOf<PlanFacts>(
    request.db.query(`SELECT ${planFieldList} FROM plans WHERE id = ?`).get(request.planId),
  );
  if (!plan) return failure("not_found", `plan ${request.planId}`);
  if (plan.status !== "done") {
    return failure("plan_not_done", `plan is ${plan.status}`, "only a done plan may land");
  }
  const steps = rowsOf<StepFacts>(
    request.db
      .query(
        "SELECT key, status FROM steps WHERE plan_id = ? AND plan_version = (SELECT version FROM plans WHERE id = ?)",
      )
      .all(request.planId, request.planId),
  );
  if (steps.length === 0) return failure("incomplete", "the plan has no steps");
  const unfinished = steps.filter((step) => step.status !== "done").map((step) => `${step.key}:${step.status}`);
  if (unfinished.length > 0) {
    return failure("incomplete", `steps are not done: ${unfinished.join(", ")}`);
  }

  const remoteName = request.remote ?? "origin";
  const target = (request.target ?? "master").replace(/^refs\/heads\//, "");
  const branchName = request.branch.replace(/^refs\/heads\//, "");
  const expected = planBranch(request.planId);
  if (branchName !== expected) {
    return failure(
      "foreign_branch",
      `branch ${branchName} does not carry plan ${request.planId}`,
      `expected ${expected}`,
    );
  }
  if (plan.branch !== null && plan.branch !== branchName) {
    return failure("foreign_branch", `plan ${request.planId} recorded branch ${plan.branch}`, branchName);
  }
  const branchHead = gitText(request.root, ["rev-parse", "--verify", `refs/heads/${branchName}`]);
  if (!branchHead) return failure("branch_missing", `branch ${branchName} does not exist`);

  const fetchRun = git(request.root, ["fetch", "--prune", remoteName]);
  if (fetchRun.code !== 0) {
    return failure("remote", `cannot fetch ${remoteName}: ${fetchRun.stderr || `exit ${fetchRun.code}`}`);
  }

  const checkedOut = worktreeEntries(request.root).find((entry) => entry.branch === `refs/heads/${target}`);
  if (checkedOut) {
    return failure(
      "target_checked_out",
      `${target} is checked out at ${checkedOut.path}`,
      "check out the plan branch before landing",
    );
  }

  let targetCommit = gitText(request.root, ["rev-parse", "--verify", `refs/heads/${target}`]);
  const trackedTarget = gitText(request.root, ["rev-parse", "--verify", remoteTarget(remoteName, target)]);
  if (targetCommit && trackedTarget) {
    if (targetCommit === trackedTarget) {
      // in sync
    } else if (git(request.root, ["merge-base", "--is-ancestor", targetCommit, trackedTarget]).code === 0) {
      const ffRun = git(request.root, ["update-ref", `refs/heads/${target}`, trackedTarget, targetCommit]);
      if (ffRun.code !== 0) return failure("moved", `${target} moved during the fetch: ${ffRun.stderr}`);
      targetCommit = trackedTarget;
    } else {
      return failure("moved", `local ${target} has commits that ${remoteName}/${target} does not`);
    }
  } else if (!targetCommit && trackedTarget) {
    const created = git(request.root, ["update-ref", `refs/heads/${target}`, trackedTarget]);
    if (created.code !== 0) return failure("internal", `cannot create local ${target}: ${created.stderr}`);
    targetCommit = trackedTarget;
  }
  if (!targetCommit) return failure("branch_missing", `target ${target} has no local or remote commit`);

  const caps = measureMergeCaps({
    root: request.root,
    branchName,
    baseRef: target,
    now: request.now,
  });
  if (caps.report.level === "hard") {
    return failure("merge_caps", summarizeMergeCaps(caps.report), "the branch exceeds a hard merge cap");
  }

  const base =
    request.baseCommit ??
    plan.base_commit ??
    rowOf<{ base_commit: string }>(
      request.db
        .query(
          `SELECT r.base_commit FROM runs r JOIN steps s ON s.id = r.step_id
           WHERE s.plan_id = ? AND r.base_commit IS NOT NULL ORDER BY r.created_at LIMIT 1`,
        )
        .get(request.planId),
    )?.base_commit ??
    null;
  if (base) {
    if (git(request.root, ["merge-base", "--is-ancestor", base, targetCommit]).code !== 0) {
      return failure("base_not_ancestor", `${base} is not an ancestor of ${target}`);
    }
    if (git(request.root, ["merge-base", "--is-ancestor", base, branchHead]).code !== 0) {
      return failure("base_not_ancestor", `${branchName} does not descend from ${base}`);
    }
  }

  const worktree = resolve(request.root, ".conductor", "worktrees", `land-${ulid(request.now)}`);
  const landingRef = `conductor-land-${ulid(request.now + 1)}`;
  mkdirSync(dirname(worktree), { recursive: true });
  const addRun = git(request.root, ["worktree", "add", "-b", landingRef, worktree, branchName]);
  if (addRun.code !== 0) {
    return failure("internal", `cannot create the landing worktree: ${addRun.stderr}`);
  }
  linkModules(request.root, worktree);

  try {
    const rebaseRun = git(worktree, ["rebase", target]);
    if (rebaseRun.code !== 0) {
      git(worktree, ["rebase", "--abort"]);
      return failure("conflict", `rebase onto ${target} conflicted`, rebaseRun.stderr);
    }
    const candidate = gitText(worktree, ["rev-parse", "HEAD"]);
    if (!candidate) return failure("internal", "the rebased tree has no HEAD");

    const gate = await runGate(request.gateCommand ?? "bun test", worktree, request.gateTimeoutMs ?? 30 * 60_000);
    if (gate.code !== 0) {
      return failure(
        "gate_failed",
        gate.hasTimedOut ? `the gate timed out after ${gate.durationMs} ms` : `the gate exited ${gate.code}`,
        gate.output,
      );
    }
    if (gate.durationMs > MERGE_CAPS_POLICY.gateHardMs) {
      removeWorktree(request.root, worktree, landingRef);
      return failure(
        "merge_caps",
        `the gate took ${gate.durationMs} ms, over the ${MERGE_CAPS_POLICY.gateHardMs} ms hard cap`,
      );
    }

    git(request.root, ["worktree", "remove", "--force", worktree]);

    const remoteNow = gitText(request.root, ["ls-remote", "--heads", remoteName, target]);
    const remoteCommit = remoteNow?.split(/\s+/)[0] ?? "";
    if (remoteCommit && remoteCommit !== targetCommit) {
      return failure(
        "moved",
        `${remoteName}/${target} moved during the landing`,
        `expected ${targetCommit}, found ${remoteCommit}`,
      );
    }

    const swapCheck = git(request.root, ["update-ref", `refs/heads/${target}`, candidate, targetCommit]);
    if (swapCheck.code !== 0) {
      return failure("moved", `${target} changed before the ref update`, swapCheck.stderr);
    }

    const pushRun = git(request.root, [
      "push",
      `--force-with-lease=refs/heads/${target}:${targetCommit}`,
      remoteName,
      `${candidate}:refs/heads/${target}`,
    ]);
    if (pushRun.code !== 0) {
      git(request.root, ["update-ref", `refs/heads/${target}`, targetCommit, candidate]);
      return failure("push_failed", `push of ${target} failed`, pushRun.stderr || pushRun.stdout);
    }

    appendTruthEvent(request.db, {
      stepId: null,
      runId: null,
      event: "plan.landed",
      commitSha: candidate,
      payload: {
        planId: request.planId,
        branch: branchName,
        target,
        remote: remoteName,
        previous: targetCommit,
        gate: { command: request.gateCommand ?? "bun test", exitCode: 0, durationMs: gate.durationMs },
      },
      now: request.now,
    });

    return {
      landed: true,
      commit: candidate,
      previous: targetCommit,
      target,
      remote: remoteName,
      branch: shortRef(branchName),
      gateExitCode: 0,
    };
  } finally {
    removeWorktree(request.root, worktree, landingRef);
    git(request.root, ["worktree", "prune"]);
  }
}
