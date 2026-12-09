import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { ConductorError, row as rowOf } from "#src/shared/core.ts";

export interface SeatWorktreeRequest {
  readonly root: string;
  readonly planId: string;
  readonly seatId: string;
  readonly branch: string | null;
  readonly baseCommit: string | null;
  readonly now: number;
}

export interface SeatWorktreeRecord {
  readonly path: string;
  readonly branch: string;
  readonly baseCommit: string;
}

const LIVE_RUN_STATES = ["queued", "running", "uncertain"] as const;

function safeName(text: string): string {
  const name = text
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (!name) throw new ConductorError("invalid_input", "a seat worktree name needs an id");
  return name;
}

function seatWorktreePath(root: string, planId: string, seatId: string): string {
  const base = resolve(root, ".conductor", "worktrees");
  const path = resolve(base, safeName(planId), `seat-${safeName(seatId)}`);
  if (!path.startsWith(base + sep)) {
    throw new ConductorError("invalid_input", `seat worktree path escapes ${base}: ${path}`);
  }
  return path;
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

/**
 * Creates the seat's worktree on the plan branch and records it on the seat and
 * on the first live run of the plan. Outside a repository there is no branch
 * and no worktree, so the call returns null.
 */
export function createSeatWorktree(db: Database, request: SeatWorktreeRequest): SeatWorktreeRecord | null {
  const isRepo = gitText(request.root, ["rev-parse", "--is-inside-work-tree"]) === "true";
  if (!isRepo) return null;
  if (!request.branch) {
    throw new ConductorError("invalid_input", `plan ${request.planId} has no branch for a seat worktree`);
  }
  const baseCommit = gitText(request.root, ["rev-parse", request.branch]) ?? request.baseCommit;
  if (!baseCommit) {
    throw new ConductorError("invalid_input", `cannot resolve ${request.branch} in ${request.root}`);
  }
  const path = seatWorktreePath(request.root, request.planId, request.seatId);
  const worktreeList = gitText(request.root, ["worktree", "list", "--porcelain"]) ?? "";
  if (existsSync(path) || worktreeList.split("\n").some((line) => line === `worktree ${path}`)) {
    throw new ConductorError("conflict", `seat worktree path already exists: ${path}`);
  }

  git(request.root, ["worktree", "add", path, request.branch]);
  const recorded = db
    .query("UPDATE seats SET worktree_path = ?, updated_at = ? WHERE id = ? AND released_at IS NULL")
    .run(path, request.now, request.seatId).changes;
  if (recorded !== 1) throw new ConductorError("conflict", `seat ${request.seatId} cannot record a worktree`);

  const liveRun = rowOf<{ id: string }>(
    db
      .query(
        `SELECT r.id AS id FROM runs r JOIN steps s ON s.id = r.step_id
         WHERE s.plan_id = ? AND r.worktree_path IS NULL AND r.status IN (?, ?, ?)
         ORDER BY r.created_at ASC, r.id ASC LIMIT 1`,
      )
      .get(request.planId, ...LIVE_RUN_STATES),
  );
  if (liveRun) {
    db.query(
      "UPDATE runs SET worktree_path = ?, base_commit = ?, updated_at = ? WHERE id = ? AND worktree_path IS NULL",
    ).run(path, baseCommit, request.now, liveRun.id);
  }
  return { path, branch: request.branch, baseCommit };
}
