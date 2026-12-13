import { existsSync } from "node:fs";
import { z } from "zod";
import { getPlan, getPlanFinish } from "#src/capabilities/plans/index.ts";
import { snapshotCommit } from "#src/capabilities/runs/index.ts";
import { getTask } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import { ConductorError } from "#src/shared/core.ts";
import { GIT } from "#src/shared/git.ts";
import { checkedRow } from "#src/shared/schema.ts";

/** Every change an order made so far, read from git, and what Conductor's rules say about it. */

export interface ChangedLine {
  readonly kind: "same" | "added" | "removed" | "gap";
  readonly text: string;
  /** Its number in the new file, or in the old one when it was removed. */
  readonly number: number;
}

export interface ChangedFile {
  readonly path: string;
  readonly kind: "added" | "changed" | "deleted";
  readonly addedCount: number;
  readonly removedCount: number;
  readonly isBinary: boolean;
  readonly lines: readonly ChangedLine[];
}

export interface ChangeSet {
  readonly title: string;
  readonly files: readonly ChangedFile[];
  /** The commit that was read; the rules are checked on the same one. */
  readonly ref: string;
  /** True while the agent is still writing. */
  readonly isOpen: boolean;
}

const worktreeRowSchema = z.object({ worktree_path: z.string() });
const LOCK_FILES = /(?:^|\/)(?:bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock)$/;
const MAX_LINES = 4_000;

export function readChangeSet(conductor: Conductor, taskId: string): ChangeSet {
  const { db, workspaceRoot } = conductor;
  const task = getTask(db, taskId);
  const plan = task?.plan_id ? getPlan(db, task.plan_id) : null;
  if (!task || !plan?.base_commit)
    throw new ConductorError("not_found", "nothing is changed yet; the work is being planned");
  const { title, base_commit: base } = plan;
  const mergeCommit = getPlanFinish(db, plan.id)?.finish_merge_commit;
  if (mergeCommit) {
    return { title, files: readDiff(workspaceRoot, [base, mergeCommit]), ref: mergeCommit, isOpen: false };
  }
  // The step being built lies on top of the finished ones, so its folder holds everything.
  // Git keeps one object store for all its folders, so the snapshot is readable from the project.
  const worktree = checkedRow(
    worktreeRowSchema,
    db
      .query(
        `SELECT r.worktree_path FROM runs r JOIN steps s ON s.id = r.step_id
         WHERE s.plan_id = ? AND r.status = 'running' AND r.worktree_path IS NOT NULL
         ORDER BY r.created_at DESC LIMIT 1`,
      )
      .get(plan.id),
  )?.worktree_path;
  const snapshot = worktree && existsSync(worktree) ? snapshotCommit(worktree) : null;
  const ref = snapshot ?? plan.branch ?? base;
  return { title, files: readDiff(workspaceRoot, [base, ref]), ref, isOpen: true };
}

/** A command or filter the project names for git never runs here. */
function readDiff(root: string, refs: readonly string[]): ChangedFile[] {
  const options = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--unified=3"];
  const args = [...GIT, "-C", root, "-c", "core.quotePath=false", "diff", ...options];
  const run = Bun.spawnSync([...args, ...refs, "--"], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new ConductorError("internal", run.stderr.toString().trim().slice(0, 200));
  return sortFiles(parseDiff(run.stdout.toString()));
}

/** What a person reads first comes first; a lock file comes last. */
function sortFiles(files: readonly ChangedFile[]): ChangedFile[] {
  return files.toSorted(
    (a, b) => Number(LOCK_FILES.test(a.path)) - Number(LOCK_FILES.test(b.path)) || a.path.localeCompare(b.path),
  );
}

export function parseDiff(text: string): ChangedFile[] {
  return text
    .split(/^diff --git /m)
    .slice(1)
    .map(parseFile);
}

function parseFile(section: string): ChangedFile {
  const [head = "", ...hunks] = section.split(/^(?=@@ )/m);
  const lines = hunks.flatMap(parseHunk).slice(0, MAX_LINES);
  const kind = /^new file mode/m.test(head) ? "added" : /^deleted file mode/m.test(head) ? "deleted" : "changed";
  return {
    path: pathOf(head),
    kind,
    addedCount: lines.filter((line) => line.kind === "added").length,
    removedCount: lines.filter((line) => line.kind === "removed").length,
    isBinary: /^Binary files /m.test(head),
    lines,
  };
}

function pathOf(head: string): string {
  const pathMatch = /^\+\+\+ "?b\/(.+?)"?\t?$/m.exec(head) ?? /^--- "?a\/(.+?)"?\t?$/m.exec(head);
  if (pathMatch?.[1]) return pathMatch[1];
  // An empty or binary file has no such line; both halves of the first line are then the same name.
  const firstLine = head.split("\n")[0] ?? "";
  return firstLine.slice(Math.ceil(firstLine.length / 2) + 2);
}

function parseHunk(hunk: string): ChangedLine[] {
  const [head = "", ...rows] = hunk.replace(/\n$/, "").split("\n");
  const numbers = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(head);
  let oldNumber = Number(numbers?.[1] ?? 1);
  let newNumber = Number(numbers?.[2] ?? 1);
  const lines: ChangedLine[] = [];
  if (newNumber > 1) lines.push({ kind: "gap", text: "", number: newNumber });
  for (const row of rows) {
    const text = row.slice(1);
    if (row.startsWith("+")) lines.push({ kind: "added", text, number: newNumber++ });
    else if (row.startsWith("-")) lines.push({ kind: "removed", text, number: oldNumber++ });
    else if (row.startsWith(" ")) {
      lines.push({ kind: "same", text, number: newNumber++ });
      oldNumber++;
    }
  }
  return lines;
}
