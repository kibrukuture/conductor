/**
 * The merge cadence is enforced as data: every reading has a target and a
 * hard value, and the hard value is the only one that refuses a landing.
 * Time is milliseconds since the epoch; lines are added plus deleted.
 */
export interface MergeCapsPolicy {
  readonly ageTargetMs: number;
  readonly ageHardMs: number;
  readonly commitTarget: number;
  readonly commitHard: number;
  readonly sliceTargetLines: number;
  readonly sliceHardLines: number;
  readonly gateHardMs: number;
}

export const MERGE_CAPS_POLICY: MergeCapsPolicy = {
  ageTargetMs: 2 * 60 * 60_000,
  ageHardMs: 4 * 60 * 60_000,
  commitTarget: 8,
  commitHard: 20,
  sliceTargetLines: 400,
  sliceHardLines: 800,
  gateHardMs: 10 * 60_000,
};

export type MergeCapName = "age" | "commits" | "slice" | "gate";
export type MergeCapLevel = "ok" | "target" | "hard";

export interface MergeCapReading {
  readonly name: MergeCapName;
  /** Null when the fact is not known yet, for example no gate has run. */
  readonly measuredMs: number | null;
  readonly measuredCount: number | null;
  readonly targetMs: number | null;
  readonly targetCount: number | null;
  readonly hardMs: number | null;
  readonly hardCount: number | null;
  readonly level: MergeCapLevel;
}

export interface MergeCapsReport {
  readonly level: MergeCapLevel;
  readonly readings: readonly MergeCapReading[];
}

export interface MergeCapsFacts {
  /** The clock the age is measured against. */
  readonly now: number;
  /** Committer time of the oldest commit the base branch does not contain. */
  readonly oldestCommitAt: number | null;
  /** Commits the base branch does not contain. */
  readonly aheadCount: number;
  /** Added plus deleted lines since the last merge or rebase onto the base. */
  readonly sliceLineCount: number;
  /** The last gate duration, when one is known. */
  readonly gateDurationMs: number | null;
}

function levelOf(measured: number | null, target: number | null, hard: number | null): MergeCapLevel {
  if (measured === null || hard === null) return "ok";
  if (measured > hard) return "hard";
  if (target !== null && measured > target) return "target";
  return "ok";
}

function reading(input: {
  name: MergeCapName;
  measuredMs?: number | null;
  measuredCount?: number | null;
  targetMs?: number | null;
  targetCount?: number | null;
  hardMs?: number | null;
  hardCount?: number | null;
}): MergeCapReading {
  const measured = input.measuredMs ?? input.measuredCount ?? null;
  const target = input.targetMs ?? input.targetCount ?? null;
  const hardLimit = input.hardMs ?? input.hardCount ?? null;
  return {
    name: input.name,
    measuredMs: input.measuredMs ?? null,
    measuredCount: input.measuredCount ?? null,
    targetMs: input.targetMs ?? null,
    targetCount: input.targetCount ?? null,
    hardMs: input.hardMs ?? null,
    hardCount: input.hardCount ?? null,
    level: levelOf(measured, target, hardLimit),
  };
}

/** Pure: no clock, no git. The same facts always produce the same report. */
export function evaluateMergeCaps(facts: MergeCapsFacts, policy: MergeCapsPolicy = MERGE_CAPS_POLICY): MergeCapsReport {
  const ageMs = facts.oldestCommitAt === null ? null : Math.max(0, facts.now - facts.oldestCommitAt);
  const readings: MergeCapReading[] = [
    reading({
      name: "age",
      measuredMs: ageMs,
      targetMs: policy.ageTargetMs,
      hardMs: policy.ageHardMs,
    }),
    reading({
      name: "commits",
      measuredCount: facts.aheadCount,
      targetCount: policy.commitTarget,
      hardCount: policy.commitHard,
    }),
    reading({
      name: "slice",
      measuredCount: facts.sliceLineCount,
      targetCount: policy.sliceTargetLines,
      hardCount: policy.sliceHardLines,
    }),
    reading({
      name: "gate",
      measuredMs: facts.gateDurationMs,
      hardMs: policy.gateHardMs,
    }),
  ];
  const level = readings.some((entry) => entry.level === "hard")
    ? "hard"
    : readings.some((entry) => entry.level === "target")
      ? "target"
      : "ok";
  return { level, readings };
}
