import {
  evaluateMergeCaps,
  MERGE_CAPS_POLICY,
  type MergeCapsPolicy,
  type MergeCapsReport,
} from "#src/capabilities/truth/domain/merge-caps.ts";
import { ConductorError } from "#src/shared/core.ts";

export interface MergeCapsMeasureRequest {
  readonly root: string;
  readonly branchName: string;
  /** The branch the caps are measured against. `master` by default. */
  readonly baseRef?: string | undefined;
  readonly gateDurationMs?: number | null | undefined;
  readonly now: number;
  readonly policy?: MergeCapsPolicy | undefined;
}

export interface MergeCapsMeasurement {
  readonly branchName: string;
  readonly baseCommit: string;
  readonly report: MergeCapsReport;
}

interface GitRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function git(root: string, args: readonly string[]): GitRun {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    code: run.exitCode,
    stdout: run.stdout.toString().trim(),
    stderr: run.stderr.toString().trim(),
  };
}

function resolveCommit(root: string, ref: string): string {
  const run = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (run.code !== 0 || !run.stdout) throw new ConductorError("invalid_input", `cannot resolve ${ref}`);
  return run.stdout;
}

/**
 * Measures the merge-caps facts from the repository. A plan is never refused
 * for the size of its diff: a plan merges whole, and only age, commit count
 * and gate duration have hard caps.
 */
export function measureMergeCaps(request: MergeCapsMeasureRequest): MergeCapsMeasurement {
  const baseRef = request.baseRef ?? "master";
  const branchName = request.branchName.replace(/^refs\/heads\//, "");
  resolveCommit(request.root, baseRef);
  resolveCommit(request.root, `refs/heads/${branchName}`);
  const baseCommit = resolveCommit(request.root, baseRef);

  const countRun = git(request.root, ["rev-list", "--count", `${baseRef}..${branchName}`]);
  const aheadCount = countRun.code === 0 ? Number.parseInt(countRun.stdout, 10) || 0 : 0;

  const logRun = git(request.root, ["log", "--format=%ct", `${baseRef}..${branchName}`]);
  const commitTimes = logRun.code === 0 ? logRun.stdout.split("\n").filter((line) => /^\d+$/.test(line)) : [];
  const oldestCommitAt =
    commitTimes.length > 0
      ? Math.min(...commitTimes.map((seconds) => Number.parseInt(seconds, 10) * 1000))
      : null;

  const report = evaluateMergeCaps(
    {
      now: request.now,
      oldestCommitAt,
      aheadCount,
      gateDurationMs: request.gateDurationMs ?? null,
    },
    request.policy ?? MERGE_CAPS_POLICY,
  );
  return { branchName, baseCommit, report };
}

function readingText(
  reading: MergeCapsReport["readings"][number],
  ms: number | null,
  count: number | null,
): string {
  if (reading.name === "age" || reading.name === "gate") {
    return ms === null ? "not run" : `${Math.round(ms / 60_000)}m`;
  }
  return count === null ? "unknown" : String(count);
}

function formatReading(reading: MergeCapsReport["readings"][number]): string {
  const measured = readingText(reading, reading.measuredMs, reading.measuredCount);
  const target = readingText(reading, reading.targetMs, reading.targetCount);
  const hardLine = readingText(reading, reading.hardMs, reading.hardCount);
  return `${reading.name} ${measured} (target ${target}, hard ${hardLine}, ${reading.level})`;
}

export function summarizeMergeCaps(report: MergeCapsReport): string {
  return report.readings.map(formatReading).join("; ");
}
