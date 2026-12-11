import type { Database } from "bun:sqlite";

import { existsSync, readdirSync, readlinkSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { type AcceptanceCriterion, runAcceptance } from "#src/agent/verify.ts";
import type { RunRow } from "#src/capabilities/runs/domain/run.ts";
import type {
  MergeFailure,
  MergeOutcome,
  MergeRequest,
  WorktreeRecord,
  WorktreeRequest,
} from "#src/capabilities/runs/domain/worktree.ts";
import { ConductorError, parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

const LIVE_RUN_STATES = ["queued", "running", "uncertain"] as const;

interface WorktreeEntry {
  readonly path: string;
  readonly branch: string | null;
}

function safeName(text: string): string {
  const name = text
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (!name) throw new ConductorError("invalid_input", "a worktree name needs an id");
  return name;
}

function worktreePath(root: string, planId: string, runId: string): string {
  const base = resolve(root, ".conductor", "worktrees");
  const path = resolve(base, safeName(planId), safeName(runId));
  if (!path.startsWith(base + sep)) {
    throw new ConductorError("invalid_input", `worktree path escapes ${base}: ${path}`);
  }
  return path;
}

function runBranch(planId: string, runId: string): string {
  // A slash after the plan id would collide with the plan branch ref.
  return `conductor/${safeName(planId)}-run-${safeName(runId)}`;
}

function realPath(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = dirname(resolved);
    if (parent === resolved) return resolved;
    return join(realPath(parent), basename(resolved));
  }
}

/** Both spellings of a path: resolved and symlink-free. */
function bothPaths(path: string): string[] {
  const resolved = resolve(path);
  const real = realPath(path);
  return resolved === real ? [resolved] : [resolved, real];
}

function deleteEmptyParents(path: string, root: string): void {
  const resolvedRoot = resolve(root, ".conductor", "worktrees");
  const realRoot = realPath(resolvedRoot);
  const rootPaths = resolvedRoot === realRoot ? [resolvedRoot] : [resolvedRoot, realRoot];
  let current = dirname(resolve(path));
  while (rootPaths.some((base) => current.startsWith(base + sep))) {
    try {
      rmdirSync(current);
    } catch {
      return;
    }
    current = dirname(current);
  }
}

function planBranchName(planId: string): string {
  return `conductor/${safeName(planId)}`;
}

function git(cwd: string, args: readonly string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) {
    throw new ConductorError("internal", `git ${args.join(" ")} failed: ${outcome.stderr.toString().trim()}`);
  }
  return outcome.stdout.toString().trim();
}

function gitText(cwd: string, args: readonly string[]): string | null {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  return outcome.exitCode === 0 ? outcome.stdout.toString().trim() : null;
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

/**
 * Claims a path for one live run. The guarded update plus the partial unique
 * index make "two runs, one worktree" impossible even across processes.
 */
export function claimWorktree(db: Database, runId: string, path: string, baseCommit: string, now: number): boolean {
  const stateList = LIVE_RUN_STATES.map(() => "?").join(",");
  const changed = db
    .query(
      `UPDATE runs SET worktree_path = ?, base_commit = ?, updated_at = ?
       WHERE id = ? AND worktree_path IS NULL AND status IN (${stateList})
         AND NOT EXISTS (
           SELECT 1 FROM runs other
           WHERE other.worktree_path = ? AND other.id <> ? AND other.status IN (${stateList})
         )`,
    )
    .run(path, baseCommit, now, runId, ...LIVE_RUN_STATES, path, runId, ...LIVE_RUN_STATES).changes;
  return changed === 1;
}

function releaseWorktree(db: Database, runId: string, path: string, now: number): void {
  db.query("UPDATE runs SET worktree_path = NULL, updated_at = ? WHERE id = ? AND worktree_path = ?").run(
    now,
    runId,
    path,
  );
}

/**
 * Creates the run's own worktree on its own branch, at the requested base.
 * The database claim happens first so a crash leaves a visible claim, not an
 * untracked directory.
 */
export function createRunWorktree(db: Database, request: WorktreeRequest): WorktreeRecord {
  const run = rowOf<RunRow>(db.query("SELECT * FROM runs WHERE id = ?").get(request.runId));
  if (!run) throw new ConductorError("not_found", `run ${request.runId}`);
  if (run.worktree_path) {
    throw new ConductorError("conflict", `run ${request.runId} already has ${run.worktree_path}`);
  }
  const path = worktreePath(request.root, request.planId, request.runId);
  const branchRef = runBranch(request.planId, request.runId);
  const baseCommit = gitText(request.root, ["rev-parse", request.baseRef ?? "HEAD"]);
  if (!baseCommit) {
    throw new ConductorError("invalid_input", `cannot resolve ${request.baseRef ?? "HEAD"} in ${request.root}`);
  }
  if (existsSync(path) || worktreeEntries(request.root).some((entry) => resolve(entry.path) === path)) {
    throw new ConductorError("conflict", `worktree path already exists: ${path}`);
  }
  if (!claimWorktree(db, request.runId, path, baseCommit, request.now)) {
    throw new ConductorError("conflict", `run ${request.runId} has no claimable worktree`);
  }
  try {
    git(request.root, ["worktree", "add", "-b", branchRef, path, baseCommit]);
  } catch (error) {
    releaseWorktree(db, request.runId, path, request.now);
    throw error;
  }
  return { path, branch: branchRef, baseCommit };
}

interface MergeStep {
  readonly status: string;
  readonly acceptance_json: string;
}

function markStepOnMergeFailure(db: Database, run: RunRow, now: number): void {
  const step = rowOf<MergeStep>(db.query("SELECT status, acceptance_json FROM steps WHERE id = ?").get(run.step_id));
  if (!step) return;
  const next = step.status === "done" ? "stale" : "blocked";
  db.query("UPDATE steps SET status = ?, updated_at = ? WHERE id = ? AND status = ?").run(
    next,
    now,
    run.step_id,
    step.status,
  );
}

function isEnginePath(path: string): boolean {
  const raw = path.replace(/^"/, "");
  return raw === ".conductor" || raw.startsWith(".conductor/");
}

function mergeFailure(kind: MergeFailure, reason: string): MergeOutcome {
  return { merged: false, kind, reason };
}

function ensurePlanBranch(root: string, planId: string, baseCommit: string | null): string {
  const refName = planBranchName(planId);
  const isExisting = gitText(root, ["rev-parse", "--verify", `refs/heads/${refName}`]);
  if (isExisting) return isExisting;
  if (!baseCommit) {
    throw new ConductorError("invalid_input", `plan branch ${refName} is missing and the run has no base commit`);
  }
  git(root, ["branch", refName, baseCommit]);
  const created = gitText(root, ["rev-parse", `refs/heads/${refName}`]);
  if (!created) throw new ConductorError("internal", `git did not create ${refName}`);
  return created;
}

/**
 * Merges a run's worktree into the plan branch only after the merged tree
 * passes the step's acceptance criteria. The branch ref moves in one guarded
 * `update-ref`, so a failed merge can never leave half a result behind.
 */
export async function mergeRunWorktree(db: Database, request: MergeRequest): Promise<MergeOutcome> {
  const run = rowOf<RunRow>(db.query("SELECT * FROM runs WHERE id = ?").get(request.runId));
  if (!run) throw new ConductorError("not_found", `run ${request.runId}`);
  const worktree = run.worktree_path;
  if (!worktree || !existsSync(worktree)) return mergeFailure("missing", "the run has no worktree to merge");

  // Conductor's own files (evidence, plan documents) are written into the
  // worktree and never merged; only the agent's uncommitted work refuses it.
  // Raw output: trimming would eat the first line's leading status column.
  const statusRun = Bun.spawnSync(["git", "-C", worktree, "status", "--porcelain"], { stdout: "pipe", stderr: "pipe" });
  if (statusRun.exitCode !== 0) return mergeFailure("dirty", "git status could not be read in the worktree");
  const dirtyPaths = statusRun.stdout
    .toString()
    .split("\n")
    .filter((line) => line.trim().length > 0 && !isEnginePath(line.slice(3)))
    .join("\n");
  if (dirtyPaths) return mergeFailure("dirty", `the worktree has uncommitted changes:\n${dirtyPaths}`);

  const planPath = worktreePath(request.root, request.planId, request.runId);
  if (resolve(worktree) !== planPath) {
    return mergeFailure("missing", `run ${request.runId} owns ${worktree}, not ${planPath}`);
  }

  const target = ensurePlanBranch(request.root, request.planId, run.base_commit);
  const checkedOut = worktreeEntries(request.root).find(
    (entry) => entry.branch === `refs/heads/${planBranchName(request.planId)}`,
  );
  if (checkedOut) {
    return mergeFailure("moved", `${planBranchName(request.planId)} is checked out at ${checkedOut.path}`);
  }

  const ancestryCheck = Bun.spawnSync(["git", "-C", worktree, "merge-base", "--is-ancestor", target, "HEAD"]);
  let kind: "fast_forward" | "rebase" = "fast_forward";
  if (ancestryCheck.exitCode !== 0) {
    kind = "rebase";
    const rebaseRun = Bun.spawnSync(["git", "-C", worktree, "rebase", planBranchName(request.planId)], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (rebaseRun.exitCode !== 0) {
      const conflictPaths = (gitText(worktree, ["diff", "--name-only", "--diff-filter=U"]) ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      Bun.spawnSync(["git", "-C", worktree, "rebase", "--abort"], { stdout: "pipe", stderr: "pipe" });
      markStepOnMergeFailure(db, run, request.now);
      const suffix = conflictPaths.length > 0 ? `: ${conflictPaths.slice(0, 20).join(", ")}` : "";
      return {
        merged: false,
        kind: "conflict",
        reason: `rebase onto ${planBranchName(request.planId)} conflicted${suffix}`,
        paths: conflictPaths,
      };
    }
  }

  const candidate = gitText(worktree, ["rev-parse", "HEAD"]);
  if (!candidate) return mergeFailure("missing", "the worktree has no commit");

  // A fast-forward keeps the tested tree. A rebase does not: the commit changes,
  // so a verdict from before the rebase is stale and must run again.
  const shouldCheckAcceptance = request.verifyAcceptance !== false || kind === "rebase";
  if (shouldCheckAcceptance) {
    const step = rowOf<MergeStep>(db.query("SELECT status, acceptance_json FROM steps WHERE id = ?").get(run.step_id));
    const criteria = parseJson<AcceptanceCriterion[]>(step?.acceptance_json ?? "[]", []);
    if (criteria.length > 0) {
      const acceptanceRun = await runAcceptance(criteria, {
        workspaceRoot: worktree,
        db,
        maxOutputBytes: request.maxOutputBytes ?? 8000,
        defaultTimeoutMs: request.timeoutMs ?? 10 * 60_000,
      });
      if (!acceptanceRun.hasPassed) {
        markStepOnMergeFailure(db, run, request.now);
        return mergeFailure("acceptance", acceptanceRun.failureSummary || "acceptance failed on the merged tree");
      }
    }
  }

  const refCheck = Bun.spawnSync(
    ["git", "-C", request.root, "update-ref", `refs/heads/${planBranchName(request.planId)}`, candidate, target],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (refCheck.exitCode !== 0) {
    return mergeFailure("moved", `plan branch changed during the merge: ${refCheck.stderr.toString().trim()}`);
  }
  const mergedTreeHash = gitText(worktree, ["rev-parse", "HEAD^{tree}"]);
  db.query("UPDATE runs SET result_commit = ?, result_tree = ?, updated_at = ? WHERE id = ? AND worktree_path = ?").run(
    candidate,
    mergedTreeHash,
    request.now,
    request.runId,
    worktree,
  );
  return { merged: true, commit: candidate, kind };
}

export interface RemoveRequest {
  readonly root: string;
  readonly runId: string;
  readonly now: number;
  readonly force?: boolean;
}

export interface ReapRequest {
  readonly root: string;
  readonly now: number;
}

function planOfRun(db: Database, runId: string): string | null {
  const row = rowOf<{ plan_id: string }>(
    db.query("SELECT s.plan_id AS plan_id FROM runs r JOIN steps s ON s.id = r.step_id WHERE r.id = ?").get(runId),
  );
  return row?.plan_id ?? null;
}

/** Deletes the run branch if it exists; an absent branch is success. */
function deleteRunBranch(root: string, planId: string | null, runId: string): void {
  if (!planId) return;
  Bun.spawnSync(["git", "-C", root, "branch", "-D", runBranch(planId, runId)], {
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Pids whose cwd is inside the tree, via /proc on Linux or lsof on macOS. */
function cwdPids(worktree: string): number[] {
  const targets = bothPaths(worktree);
  const pids = new Set<number>();
  if (existsSync("/proc")) {
    for (const entry of readdirSync("/proc")) {
      const pid = Number(entry);
      if (!Number.isInteger(pid) || pid <= 1) continue;
      try {
        const cwd = readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, "");
        if (targets.some((target) => cwd === target || cwd.startsWith(target + sep))) pids.add(pid);
      } catch {
        // the process exited between readdir and readlink
      }
    }
    return [...pids];
  }
  const outcome = Bun.spawnSync(["lsof", "-a", "-d", "cwd", "-Fn"], {
    stdout: "pipe",
    stderr: "ignore",
    timeout: 10_000,
    killSignal: "SIGKILL" as const,
  });
  let pid = 0;
  for (const line of outcome.stdout.toString().split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      continue;
    }
    if (!line.startsWith("n") || pid <= 1) continue;
    const cwd = line.slice(1);
    if (targets.some((target) => cwd === target || cwd.startsWith(target + sep))) pids.add(pid);
  }
  return [...pids];
}

/** Kills processes whose working directory is inside a worktree being removed. */
function killWorktreeProcesses(worktree: string): number {
  const pids = new Set<number>(cwdPids(worktree));
  if (existsSync(worktree)) {
    const outcome = Bun.spawnSync(["lsof", "-t", "+D", worktree], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 5_000,
      killSignal: "SIGKILL" as const,
    });
    for (const line of outcome.stdout.toString().split("\n")) {
      const pid = Number(line.trim());
      if (Number.isInteger(pid) && pid > 1) pids.add(pid);
    }
  }
  let killCount = 0;
  for (const pid of pids) {
    if (pid <= 1 || pid === process.pid) continue;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        continue;
      }
    }
    killCount += 1;
  }
  return killCount;
}

function isManagedWorktree(root: string, worktree: string): boolean {
  const targets = bothPaths(worktree);
  return bothPaths(resolve(root, ".conductor", "worktrees")).some((base) =>
    targets.some((target) => target === base || target.startsWith(base + sep)),
  );
}

function deleteWorktreeDirectory(db: Database, root: string, runId: string, worktree: string, now: number): void {
  if (!isManagedWorktree(root, worktree)) {
    db.query("UPDATE runs SET worktree_path = NULL, updated_at = ? WHERE id = ? AND worktree_path = ?").run(
      now,
      runId,
      worktree,
    );
    return;
  }
  killWorktreeProcesses(worktree);
  const isRegistered = worktreeEntries(root).some((entry) => realPath(entry.path) === realPath(worktree));
  if (isRegistered) {
    Bun.spawnSync(["git", "-C", root, "worktree", "remove", "--force", worktree], {
      stdout: "pipe",
      stderr: "pipe",
    });
  }
  if (existsSync(worktree)) {
    // Git refused or the registration is gone: clear the directory directly.
    try {
      rmSync(worktree, { recursive: true, force: true });
    } catch {
      // a hand-removed directory is already the desired state
    }
  }
  // Prune even when the directory was already gone by hand: the admin entry
  // under .git/worktrees must not survive the claim.
  Bun.spawnSync(["git", "-C", root, "worktree", "prune", "--expire", "now"], { stdout: "pipe", stderr: "pipe" });
  deleteEmptyParents(worktree, root);
  db.query("UPDATE runs SET worktree_path = NULL, updated_at = ? WHERE id = ? AND worktree_path = ?").run(
    now,
    runId,
    worktree,
  );
}

/** Removes a finished run's worktree and branch, idempotently by run id. */
export function deleteRunWorktree(db: Database, request: RemoveRequest): boolean {
  const run = rowOf<RunRow>(db.query("SELECT * FROM runs WHERE id = ?").get(request.runId));
  if (!run) throw new ConductorError("not_found", `run ${request.runId}`);
  const hasLiveRun = LIVE_RUN_STATES.some((status) => status === run.status);
  if (hasLiveRun && request.force !== true) {
    throw new ConductorError("conflict", `run ${request.runId} is ${run.status}; force removes it`);
  }
  const worktree = run.worktree_path;
  if (worktree) deleteWorktreeDirectory(db, request.root, run.id, worktree, request.now);
  const planId = planOfRun(db, run.id);
  deleteRunBranch(request.root, planId, run.id);
  return worktree !== null;
}

interface ReapCandidate {
  readonly run_id: string;
  readonly step_status: string;
  readonly plan_status: string;
}

function isTerminalCandidate(candidate: ReapCandidate): boolean {
  // The run finishing is not the step finishing: verification still merges
  // from the worktree after the run reports success, so the step status is the
  // only safe signal that the directory is no longer needed.
  if (["blocked", "stale", "done", "cancelled"].includes(candidate.step_status)) return true;
  if (["cancelled", "done"].includes(candidate.plan_status)) return true;
  return candidate.plan_status === "paused";
}

/** Reaps every worktree whose run, step or plan has reached a terminal state. */
export function reapWorktrees(db: Database, request: ReapRequest): number {
  const candidates = rowsOf<ReapCandidate>(
    db
      .query(
        `SELECT r.id AS run_id, s.status AS step_status, p.status AS plan_status
         FROM runs r JOIN steps s ON s.id = r.step_id JOIN plans p ON p.id = s.plan_id
         WHERE r.worktree_path IS NOT NULL ORDER BY r.id`,
      )
      .all(),
  );
  let reaped = 0;
  for (const candidate of candidates) {
    if (!isTerminalCandidate(candidate)) continue;
    if (deleteRunWorktree(db, { root: request.root, runId: candidate.run_id, now: request.now, force: true })) {
      reaped += 1;
    }
  }
  return reaped;
}

/**
 * Startup sweep: remove every worktree directory under the managed root that
 * no live run claims, clear stale claims, and prune the admin files. A crash
 * can leave directories that no transition ever reached.
 */
export function reapOrphanWorktrees(db: Database, request: ReapRequest): number {
  const base = realPath(resolve(request.root, ".conductor", "worktrees"));
  const livePaths = new Set<string>();
  for (const row of rowsOf<{ worktree_path: string }>(
    db
      .query(
        `SELECT r.worktree_path AS worktree_path FROM runs r JOIN steps s ON s.id = r.step_id
         WHERE r.worktree_path IS NOT NULL
           AND (r.status IN (?, ?, ?) OR s.status IN ('pending', 'ready', 'running', 'verifying', 'repairing'))`,
      )
      .all(...LIVE_RUN_STATES),
  )) {
    for (const path of bothPaths(row.worktree_path)) livePaths.add(path);
  }
  let reaped = 0;
  for (const entry of worktreeEntries(request.root)) {
    const path = realPath(entry.path);
    const paths = bothPaths(entry.path);
    if (!paths.some((path) => path.startsWith(base + sep))) continue;
    if (paths.some((path) => livePaths.has(path))) continue;
    const outcome = Bun.spawnSync(["git", "-C", request.root, "worktree", "remove", "--force", path], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (outcome.exitCode !== 0 || existsSync(path)) rmSync(path, { recursive: true, force: true });
    if (entry.branch?.startsWith("refs/heads/")) {
      Bun.spawnSync(["git", "-C", request.root, "branch", "-D", entry.branch.slice("refs/heads/".length)], {
        stdout: "pipe",
        stderr: "pipe",
      });
    }
    deleteEmptyParents(path, request.root);
    reaped += 1;
  }
  Bun.spawnSync(["git", "-C", request.root, "worktree", "prune", "--expire", "now"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    rmdirSync(base);
  } catch {
    // another run still owns a directory under it
  }
  const worktreeRows = rowsOf<{ id: string; worktree_path: string }>(
    db.query("SELECT id, worktree_path FROM runs WHERE worktree_path IS NOT NULL").all(),
  );
  for (const run of worktreeRows) {
    const paths = bothPaths(run.worktree_path);
    if (paths.some((path) => livePaths.has(path)) || existsSync(run.worktree_path)) continue;
    db.query("UPDATE runs SET worktree_path = NULL, updated_at = ? WHERE id = ? AND worktree_path = ?").run(
      request.now,
      run.id,
      run.worktree_path,
    );
    const planId = planOfRun(db, run.id);
    deleteRunBranch(request.root, planId, run.id);
  }
  return reaped;
}

/** Every worktree git knows about, for diagnostics and refusal messages. */
export function listWorktrees(root: string): WorktreeEntry[] {
  return worktreeEntries(root);
}

/** The worktrees this database has claimed, live or not. */
export function claimedWorktrees(db: Database): { run_id: string; worktree_path: string }[] {
  return rowsOf<{ run_id: string; worktree_path: string }>(
    db.query("SELECT id AS run_id, worktree_path FROM runs WHERE worktree_path IS NOT NULL ORDER BY id").all(),
  );
}
