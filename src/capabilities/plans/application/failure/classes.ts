/**
 * Every reason a step can stop, in one closed list. A kind is terminal only
 * when no action the system can take will change the verdict.
 */
export type FailureKind =
  | "binding_missing"
  | "merge_failed"
  | "commit_refused"
  | "acceptance_failed"
  | "evidence_gap"
  | "unrelated_failure"
  | "identity_stale"
  | "worktree_unsupported"
  | "gate_change_refused"
  | "check_failed"
  | "attempts_exhausted";

export interface FailureRule {
  readonly kind: FailureKind;
  readonly isTerminal: boolean;
  readonly remedy: string;
}

export const MAX_ATTEMPTS = 4;

export const FAILURE_RULES: readonly FailureRule[] = [
  { kind: "binding_missing", isTerminal: false, remedy: "commit the work in the run worktree, then re-verify" },
  {
    kind: "merge_failed",
    isTerminal: false,
    remedy:
      "another step changed the named paths first: redo this step's change on the current plan branch, then re-verify",
  },
  {
    kind: "commit_refused",
    isTerminal: false,
    remedy: "remove what the commit refused (a secret, or a change outside this step), then re-verify",
  },
  { kind: "acceptance_failed", isTerminal: false, remedy: "fix the acceptance failure, then re-run the acceptance" },
  { kind: "evidence_gap", isTerminal: false, remedy: "re-run the acceptance so the evidence manifest is regenerated" },
  {
    kind: "unrelated_failure",
    isTerminal: false,
    remedy: "re-scope the failure to the step that owns the changed file",
  },
  { kind: "identity_stale", isTerminal: false, remedy: "re-verify the proof against the new plan head" },
  { kind: "worktree_unsupported", isTerminal: true, remedy: "none: the runtime cannot isolate a worktree" },
  {
    kind: "gate_change_refused",
    isTerminal: false,
    remedy:
      "put what was changed or removed in the named protected files back as it was; add a new script or a stricter option instead, then re-verify",
  },
  {
    kind: "check_failed",
    isTerminal: false,
    remedy: "fix every finding listed, at the file and line it names, the way its fix line says, then re-verify",
  },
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
  if (summary.startsWith("conductor check ")) return "check_failed";
  if (summary.includes("gate change refused")) return "gate_change_refused";
  if (summary.includes("run binding missing")) return "binding_missing";
  // Uncommitted work is not a conflict: it needs a commit, not a resolution.
  if (summary.includes("worktree merge failed: dirty")) return "binding_missing";
  if (summary.includes("worktree merge failed")) return "merge_failed";
  if (summary.includes("auto-commit refused")) return "commit_refused";
  if (summary.includes("unrelated failure")) return "unrelated_failure";
  if (summary.includes("evidence")) return "evidence_gap";
  if (summary.includes("commit_unreachable") || summary.includes("stale")) return "identity_stale";
  if (summary.includes("worktree_unsupported") || summary.includes("cannot isolate")) return "worktree_unsupported";
  return "acceptance_failed";
}

/**
 * Whether the step may try again at its current level. A step that climbed a
 * level was given more attempts than MAX_ATTEMPTS; stopping it earlier would
 * block it with attempts left, and only a step that used them all climbs again.
 */
export function shouldRepair(kind: FailureKind, attemptCount: number, maxAttempts = MAX_ATTEMPTS): boolean {
  return !ruleFor(kind).isTerminal && attemptCount < Math.max(MAX_ATTEMPTS, maxAttempts);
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
