import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { GIT } from "#src/shared/git.ts";

export interface CaptureFileChangesInput {
  readonly db: Database;
  readonly runId: string;
  readonly cwd: string;
  readonly baseCommit: string | null;
  readonly resultCommit: string | null;
  readonly untrackedPaths: readonly string[];
  readonly now: number;
}

export type FileChangeKind = "added" | "modified" | "deleted" | "renamed";

interface Change {
  readonly path: string;
  readonly oldPath: string | null;
  readonly kind: FileChangeKind;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly isBinary: boolean;
}

const MAX_FILES = 1_000;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

function git(cwd: string, args: readonly string[]): string | null {
  const run = Bun.spawnSync([...GIT, "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  return run.exitCode === 0 ? run.stdout.toString() : null;
}

function kindOf(letter: string): FileChangeKind {
  if (letter === "A") return "added";
  if (letter === "D") return "deleted";
  if (letter === "R" || letter === "C") return "renamed";
  return "modified";
}

function nameStatus(
  cwd: string,
  base: string,
  targetCommit: string,
): Map<string, { kind: FileChangeKind; oldPath: string | null }> {
  const output = git(cwd, ["diff", "--name-status", "-M", base, targetCommit]);
  const status = new Map<string, { kind: FileChangeKind; oldPath: string | null }>();
  if (!output) return status;
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const code = parts[0] ?? "";
    if (code.startsWith("R") || code.startsWith("C")) {
      const oldPath = parts[1] ?? null;
      const path = parts[2] ?? oldPath;
      if (path) status.set(path, { kind: "renamed", oldPath });
      continue;
    }
    const path = parts[1];
    if (path) status.set(path, { kind: kindOf(code.slice(0, 1)), oldPath: null });
  }
  return status;
}

/** Git prints a rename as "old => new" or "{dir => dir}/file". */
function numstatPath(path: string): string {
  if (!path.includes("=>")) return path;
  const [left, right] = path.split("=>");
  const rightText = (right ?? "").trim().replace(/[{}]/g, "").trim();
  const leftText = (left ?? "").trim().replace(/[{}]/g, "").trim();
  if (leftText.endsWith("/") && rightText.startsWith("/")) return `${leftText}${rightText.slice(1)}`;
  return rightText || leftText;
}

function numberOrNull(raw: string | undefined): number | null {
  if (raw === undefined || raw === "-") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function countUntracked(cwd: string, path: string): { additions: number | null; isBinary: boolean } {
  const root = resolve(cwd);
  const absolute = resolve(join(root, path));
  if (!absolute.startsWith(root + sep)) return { additions: null, isBinary: false };
  try {
    if (!statSync(absolute).isFile()) return { additions: null, isBinary: false };
    const buffer = readFileSync(absolute);
    if (buffer.includes(0)) return { additions: null, isBinary: true };
    if (buffer.length > MAX_TEXT_BYTES) return { additions: null, isBinary: false };
    const text = buffer.toString("utf8");
    if (text.length === 0) return { additions: 0, isBinary: false };
    return { additions: text.split("\n").length - (text.endsWith("\n") ? 1 : 0), isBinary: false };
  } catch {
    return { additions: null, isBinary: false };
  }
}

/**
 * Captures the run's file changes as counts, never as patch content. A git
 * failure records nothing; the status surface then says the stats are unknown.
 */
export function captureRunFileChanges(input: CaptureFileChangesInput): number {
  if (!input.baseCommit || !input.resultCommit) return 0;
  const status = nameStatus(input.cwd, input.baseCommit, input.resultCommit);
  const numstat = git(input.cwd, ["diff", "--numstat", "-M", input.baseCommit, input.resultCommit]);
  if (!numstat) return 0;

  const changes = new Map<string, Change>();
  for (const line of numstat.split("\n")) {
    if (!line.trim()) continue;
    const first = line.indexOf("\t");
    const second = line.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const additions = numberOrNull(line.slice(0, first));
    const deletions = numberOrNull(line.slice(first + 1, second));
    const rawPath = line.slice(second + 1);
    if (!rawPath) continue;
    const path = numstatPath(rawPath);
    const fact =
      status.get(path) ?? [...status.entries()].find(([, entry]) => entry.oldPath === path)?.[1] ?? status.get(rawPath);
    changes.set(path, {
      path,
      oldPath: fact?.oldPath ?? null,
      kind: fact?.kind ?? "modified",
      additions,
      deletions,
      isBinary: additions === null && deletions === null,
    });
  }

  for (const path of input.untrackedPaths) {
    if (!path || changes.has(path)) continue;
    const counted = countUntracked(input.cwd, path);
    changes.set(path, {
      path,
      oldPath: null,
      kind: "added",
      additions: counted.additions,
      deletions: 0,
      isBinary: counted.isBinary,
    });
  }

  let written = 0;
  const statement = input.db.query(
    `INSERT INTO run_file_changes (
       run_id, path, old_path, change_kind, additions, deletions, is_binary, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(run_id, path) DO UPDATE SET
       old_path = excluded.old_path,
       change_kind = excluded.change_kind,
       additions = excluded.additions,
       deletions = excluded.deletions,
       is_binary = excluded.is_binary,
       updated_at = excluded.updated_at`,
  );
  for (const change of changes.values()) {
    if (written >= MAX_FILES) break;
    statement.run(
      input.runId,
      change.path,
      change.oldPath,
      change.kind,
      change.additions,
      change.deletions,
      change.isBinary ? 1 : 0,
      input.now,
      input.now,
    );
    written++;
  }
  return written;
}
