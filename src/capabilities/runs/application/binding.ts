import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { authorizeGateChange } from "#src/capabilities/approvals/index.ts";
import type { RunRow } from "#src/capabilities/runs/domain/run.ts";
import { ConductorError, row as rowOf, toJson } from "#src/shared/core.ts";
import { isGateFile } from "#src/shared/gates.ts";

export interface BindingRequest {
  readonly runId: string;
  readonly root: string;
  readonly now: number;
}

export interface BindingResult {
  readonly bound: boolean;
  readonly noCodeChange: boolean;
  readonly reason: string | null;
}

interface GitRun {
  readonly code: number;
  readonly stdout: string;
}

function git(root: string, args: readonly string[]): GitRun {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, stdout: run.stdout.toString().trim() };
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function evidenceFor(root: string, stepId: string, runId: string): { hash: string; path: string } | null {
  const path = join(root, ".conductor", "evidence", stepId, runId, "manifest.json");
  if (!existsSync(path)) return null;
  const bytes = readFileSync(path);
  return { hash: sha256(bytes.toString("utf8")), path: relative(root, path) };
}

interface BindingFields {
  readonly baseCommit: string | null;
  readonly resultCommit: string | null;
  readonly resultTree: string | null;
  readonly changedPaths: string;
  readonly untrackedPaths: string;
  readonly evidenceHash: string | null;
  readonly evidencePath: string | null;
  readonly worktreePath: string;
  readonly noCodeChange: number;
}

function updateRun(db: Database, runId: string, fields: BindingFields, now: number): void {
  db.query(
    `UPDATE runs SET base_commit = ?, result_commit = ?, result_tree = ?, changed_paths_json = ?,
       untracked_paths_json = ?, evidence_hash = ?, evidence_path = ?, worktree_path = ?, no_code_change = ?,
       updated_at = ?
     WHERE id = ?`,
  ).run(
    fields.baseCommit,
    fields.resultCommit,
    fields.resultTree,
    fields.changedPaths,
    fields.untrackedPaths,
    fields.evidenceHash,
    fields.evidencePath,
    fields.worktreePath,
    fields.noCodeChange,
    now,
    runId,
  );
}

/**
 * Binds a run to the commit and tree it produced. A run with nothing to bind
 * must say so explicitly; it cannot silently leave the columns empty.
 */
export function recordRunBinding(db: Database, request: BindingRequest): BindingResult {
  const run = rowOf<RunRow>(db.query("SELECT * FROM runs WHERE id = ?").get(request.runId));
  if (!run) throw new ConductorError("not_found", `run ${request.runId}`);
  const stepId = run.step_id;
  const evidence = evidenceFor(request.root, stepId, request.runId);
  // Scope every git read to the tree this run owns. The shared root may carry
  // another plan's worktree or dirty files, and this run must never bind them.
  const cwd = run.worktree_path && existsSync(run.worktree_path) ? run.worktree_path : request.root;
  const isGit = git(cwd, ["rev-parse", "--is-inside-work-tree"]).stdout === "true";

  if (!isGit) {
    // A synthetic or non-git workspace has no commits; the explicit
    // no-code-change flag is the only honest binding it can carry.
    updateRun(
      db,
      request.runId,
      {
        baseCommit: run.base_commit,
        resultCommit: null,
        resultTree: null,
        changedPaths: toJson([]),
        untrackedPaths: toJson([]),
        evidenceHash: evidence?.hash ?? null,
        evidencePath: evidence?.path ?? null,
        worktreePath: run.worktree_path ?? request.root,
        noCodeChange: 1,
      },
      request.now,
    );
    return { bound: true, noCodeChange: true, reason: null };
  }

  const head = run.result_commit ? { code: 0, stdout: run.result_commit } : git(cwd, ["rev-parse", "HEAD"]);
  if (head.code !== 0) {
    updateRun(
      db,
      request.runId,
      {
        baseCommit: run.base_commit,
        resultCommit: null,
        resultTree: null,
        changedPaths: toJson([]),
        untrackedPaths: toJson([]),
        evidenceHash: evidence?.hash ?? null,
        evidencePath: evidence?.path ?? null,
        worktreePath: run.worktree_path ?? request.root,
        noCodeChange: 1,
      },
      request.now,
    );
    return { bound: true, noCodeChange: true, reason: null };
  }

  // The base is a fact recorded at dispatch. Never infer it from HEAD^: on a
  // merge commit the first parent is the merged branch, not this attempt's
  // start, so the diff would be someone else's work.
  const base = run.base_commit;
  if (!base) {
    return {
      bound: false,
      noCodeChange: false,
      reason: "the run has no recorded base commit; commit the work and retry",
    };
  }
  const ancestorCheck = git(cwd, ["merge-base", "--is-ancestor", base, "HEAD"]);
  if (ancestorCheck.code !== 0) {
    return {
      bound: false,
      noCodeChange: false,
      reason: "the run base is not an ancestor of HEAD; commit the work and retry",
    };
  }
  const treeHash = git(cwd, ["rev-parse", "HEAD^{tree}"]);
  const changed = git(cwd, ["diff", "--name-only", `${base}..HEAD`]);
  if (changed.code !== 0) {
    return { bound: false, noCodeChange: false, reason: `cannot diff ${base.slice(0, 12)}..HEAD` };
  }
  const changedPaths = changed.stdout.split("\n").filter((entry) => entry.length > 0);
  const gatePaths = changedPaths.filter(isGateFile);
  if (gatePaths.length > 0) {
    const message = git(cwd, ["show", "-s", "--format=%B", "HEAD"]);
    const verdict = authorizeGateChange(db, message.stdout, gatePaths, request.now);
    if (!verdict.ok) {
      return { bound: false, noCodeChange: false, reason: `gate change refused: ${verdict.reason}` };
    }
  }
  const untrackedRun = git(cwd, ["ls-files", "--others", "--exclude-standard"]);
  const untrackedPaths =
    untrackedRun.code === 0 ? untrackedRun.stdout.split("\n").filter((entry) => entry.length > 0) : [];
  // Porcelain keeps a leading status space, so read the raw stdout; the
  // trimmed git() helper would eat the first path's first character.
  const dirtyRun = Bun.spawnSync(["git", "-C", cwd, "status", "--porcelain", "--untracked-files=no"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const dirtyPaths =
    dirtyRun.exitCode === 0
      ? dirtyRun.stdout
          .toString()
          .split("\n")
          .filter((entry) => entry.length > 0)
          .map((entry) => entry.slice(3))
      : [];
  // Refuse before writing a result: a tracked dirty tree has no commit to bind,
  // and pinning HEAD here would hide the commit the next attempt makes. An
  // unrelated untracked file is recorded, never fatal.
  if (dirtyPaths.length > 0) {
    updateRun(
      db,
      request.runId,
      {
        baseCommit: base,
        resultCommit: null,
        resultTree: null,
        changedPaths: toJson(changedPaths),
        untrackedPaths: toJson(untrackedPaths),
        evidenceHash: evidence?.hash ?? null,
        evidencePath: evidence?.path ?? null,
        worktreePath: run.worktree_path ?? request.root,
        noCodeChange: 0,
      },
      request.now,
    );
    return {
      bound: false,
      noCodeChange: false,
      reason: `the worktree has uncommitted tracked changes: ${dirtyPaths.join(", ")}`,
    };
  }
  const isNoCodeChange = changedPaths.length === 0;

  updateRun(
    db,
    request.runId,
    {
      baseCommit: base,
      resultCommit: head.stdout,
      resultTree: treeHash.code === 0 ? treeHash.stdout : null,
      changedPaths: toJson(changedPaths),
      untrackedPaths: toJson(untrackedPaths),
      evidenceHash: evidence?.hash ?? null,
      evidencePath: evidence?.path ?? null,
      worktreePath: run.worktree_path ?? request.root,
      noCodeChange: isNoCodeChange ? 1 : 0,
    },
    request.now,
  );

  if (!treeHash.stdout) {
    return { bound: false, noCodeChange: isNoCodeChange, reason: "the run has no result tree" };
  }
  return { bound: true, noCodeChange: isNoCodeChange, reason: null };
}

/** A step is done only with a bound succeeded run or an explicit no-code-change. */
export function assertStepBound(db: Database, stepId: string): BindingResult {
  const run = rowOf<RunRow>(db.query("SELECT * FROM runs WHERE step_id = ? ORDER BY attempt DESC LIMIT 1").get(stepId));
  if (!run) return { bound: false, noCodeChange: false, reason: "the step has no run" };
  if (run.no_code_change === 1) return { bound: true, noCodeChange: true, reason: null };
  if (run.result_commit && run.result_tree && run.changed_paths_json !== null) {
    return { bound: true, noCodeChange: false, reason: null };
  }
  return { bound: false, noCodeChange: false, reason: `run ${run.id} has no commit binding` };
}
