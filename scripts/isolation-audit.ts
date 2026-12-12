/**
 * Audits the isolation machinery before anything is enabled. Every claim the
 * plan depends on is read from the live configuration, the database, the git
 * worktree list or the source, then written to
 * .conductor/measurements/isolation-audit.json.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";
import { defaultDatabasePath } from "#src/shared/state-dir.ts";

const WORKTREE = process.cwd();

/** The main checkout, so a run inside an isolated worktree reads the live DB. */
function mainRoot(cwd: string): string {
  const common = Bun.spawnSync(["git", "-C", cwd, "rev-parse", "--git-common-dir"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const path = common.exitCode === 0 ? common.stdout.toString().trim() : "";
  if (!path) return cwd;
  return dirname(resolve(cwd, path));
}

const ROOT = mainRoot(WORKTREE);
const OUTPUT = join(ROOT, ".conductor/measurements/isolation-audit.json");

const runPathRowSchema = z.object({ id: z.string(), worktree_path: z.string() });

function countRuns(): { total: number; atRoot: number; isolated: number } {
  const db = openDatabase(defaultDatabasePath(ROOT));
  const paths = checkedRows(
    runPathRowSchema,
    db.query("SELECT id, worktree_path FROM runs WHERE worktree_path IS NOT NULL").all(),
  );
  return {
    total: paths.length,
    atRoot: paths.filter((entry) => entry.worktree_path === ROOT).length,
    isolated: paths.filter((entry) => entry.worktree_path !== ROOT).length,
  };
}

function seatCount(): number {
  const db = openDatabase(defaultDatabasePath(ROOT));
  const seats = checkedRow(z.object({ count: z.number() }), db.query("SELECT COUNT(*) AS count FROM seats").get());
  return seats?.count ?? 0;
}

function sourceText(path: string): string {
  return readFileSync(join(WORKTREE, path), "utf8");
}

function callersOf(symbol: string, files: readonly string[]): string[] {
  const hits: string[] = [];
  for (const file of files) {
    const text = sourceText(file);
    const index = text.indexOf(`${symbol}(`);
    if (index === -1) continue;
    const before = text.slice(0, index);
    const isDefinition = before.endsWith("function ") || before.endsWith("export function ");
    if (!isDefinition) hits.push(file);
  }
  return hits;
}

function git(root: string, args: readonly string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return outcome.exitCode === 0 ? outcome.stdout.toString().trim() : "";
}

function sourceFiles(): string[] {
  const outcome = Bun.spawnSync(["git", "-C", WORKTREE, "ls-files", "src"], { stdout: "pipe", stderr: "pipe" });
  return outcome.stdout
    .toString()
    .split("\n")
    .filter((path) => path.endsWith(".ts"));
}

function main(): number {
  const config = { ...DEFAULT_CONFIG.policy };
  const runs = countRuns();
  const callers = callersOf("deleteRunWorktree", sourceFiles());
  const worktrees = git(ROOT, ["worktree", "list", "--porcelain"])
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length;
  const audit = {
    isolateWorktrees: config.isolateWorktrees,
    seats: seatCount(),
    runs,
    deleteRunWorktreeCallers: callers,
    gitWorktrees: worktrees,
    mergeVerifyAcceptance: sourceText("src/capabilities/plans/application/verification.ts").includes(
      "verifyAcceptance: false",
    ),
    bindingDirtyRoot:
      sourceText("src/capabilities/runs/application/binding.ts").includes("git(request.root") &&
      sourceText("src/capabilities/runs/application/binding.ts").includes('status", "--porcelain"'),
    worktreeFileExists: existsSync(join(ROOT, "src/capabilities/runs/application/worktree.ts")),
    seatWorktreeFileExists: existsSync(join(ROOT, "src/capabilities/sessions/application/seat-worktree.ts")),
  };
  mkdirSync(join(ROOT, ".conductor/measurements"), { recursive: true });
  writeFileSync(OUTPUT, `${JSON.stringify(audit, null, 2)}\n`);
  console.log(JSON.stringify(audit, null, 2));
  // The report is a state, not a one-time snapshot. Before the fix it must show
  // isolation off, runs at the root and no reaper callers. After the fix it must
  // show isolation on, no claim left at the root and the reaper wired.
  const failures = audit.isolateWorktrees
    ? [
        audit.runs.atRoot === 0 ? null : `${audit.runs.atRoot} run(s) still claim the shared root`,
        callers.length > 0 ? null : "the reaper is not called anywhere",
      ].filter((failure) => failure !== null)
    : [
        audit.seats === 0 ? null : `seats table already has ${audit.seats} rows`,
        audit.runs.total > 0 && audit.runs.atRoot > 0 ? null : "no run points at the shared root",
        callers.length === 0 ? null : `deleteRunWorktree already called in ${callers.join(", ")}`,
      ].filter((failure) => failure !== null);
  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    return 1;
  }
  console.log(
    audit.isolateWorktrees
      ? `audit: isolation is on, ${audit.runs.total} run(s) keep a worktree, ${audit.runs.atRoot} at the root, reaper called in ${callers.length} file(s)`
      : "audit: isolation is off, runs share the root, no reaper is called",
  );
  return 0;
}

if (import.meta.main) process.exit(main());
