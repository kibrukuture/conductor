/**
 * Every reason a step can stop, in one closed list. A kind is terminal only
 * when no action the system can take will change the verdict.
 */
export type FailureKind =
  | "binding_missing"
  | "merge_failed"
  | "acceptance_failed"
  | "evidence_gap"
  | "unrelated_failure"
  | "identity_stale"
  | "worktree_unsupported"
  | "gate_change_refused"
  | "attempts_exhausted";

export interface FailureRule {
  readonly kind: FailureKind;
  readonly isTerminal: boolean;
  readonly remedy: string;
}

export const MAX_ATTEMPTS = 4;

export const FAILURE_RULES: readonly FailureRule[] = [
  { kind: "binding_missing", isTerminal: false, remedy: "commit the work in the run worktree, then re-verify" },
  { kind: "merge_failed", isTerminal: false, remedy: "resolve the named conflicting paths, then re-verify" },
  { kind: "acceptance_failed", isTerminal: false, remedy: "fix the acceptance failure, then re-run the acceptance" },
  { kind: "evidence_gap", isTerminal: false, remedy: "re-run the acceptance so the evidence manifest is regenerated" },
  {
    kind: "unrelated_failure",
    isTerminal: false,
    remedy: "re-scope the failure to the step that owns the changed file",
  },
  { kind: "identity_stale", isTerminal: false, remedy: "re-verify the proof against the new plan head" },
  { kind: "worktree_unsupported", isTerminal: true, remedy: "none: the runtime cannot isolate a worktree" },
  { kind: "gate_change_refused", isTerminal: true, remedy: "none without an approved gate-work change" },
  { kind: "attempts_exhausted", isTerminal: true, remedy: "none: every rung of the ladder was used" },
];

export interface RepairDigest {
  readonly kind: FailureKind;
  readonly remedy: string;
  readonly files: readonly string[];
  readonly commands: readonly string[];
  readonly postCondition: string;
  readonly evidenceHashes: readonly string[];
}

export function ruleFor(kind: FailureKind): FailureRule {
  const rule = FAILURE_RULES.find((entry) => entry.kind === kind);
  if (!rule) throw new Error(`unknown failure kind ${kind}`);
  return rule;
}

export function classifyFailure(summary: string): FailureKind {
  if (summary.includes("run binding missing")) return "binding_missing";
  if (summary.includes("worktree merge failed")) return "merge_failed";
  if (summary.includes("unrelated failure")) return "unrelated_failure";
  if (summary.includes("evidence")) return "evidence_gap";
  if (summary.includes("commit_unreachable") || summary.includes("stale")) return "identity_stale";
  if (summary.includes("gate change refused")) return "gate_change_refused";
  if (summary.includes("worktree_unsupported") || summary.includes("cannot isolate")) return "worktree_unsupported";
  return "acceptance_failed";
}

export function shouldRepair(kind: FailureKind, attemptCount: number): boolean {
  return !ruleFor(kind).isTerminal && attemptCount < MAX_ATTEMPTS;
}

export function digestFor(
  kind: FailureKind,
  detail: { files?: readonly string[]; evidenceHashes?: readonly string[] } = {},
): RepairDigest {
  const rule = ruleFor(kind);
  return {
    kind,
    remedy: rule.remedy,
    files: detail.files ?? [],
    commands: ["conductor check"],
    postCondition: "the acceptance passes on the repaired tree and the run binds",
    evidenceHashes: detail.evidenceHashes ?? [],
  };
}
