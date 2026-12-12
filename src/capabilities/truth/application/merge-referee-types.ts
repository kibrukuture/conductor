import type { Database } from "bun:sqlite";
import type { MergeFinding } from "#src/capabilities/truth/application/merge-findings.ts";
export interface MergeCheck {
  readonly name: string;
  readonly hasPassed: boolean;
  readonly detail?: string;
}

export interface MergeSecret {
  readonly path: string;
  readonly rule: string;
}

export interface MergeFacts {
  readonly planId: string;
  readonly branch: string;
  readonly base: string;
  readonly commit: string;
  readonly diff: string;
  readonly changedPaths: readonly string[];
  readonly checks: readonly MergeCheck[];
  readonly secrets?: readonly MergeSecret[] | undefined;
  readonly protectedPaths?: readonly string[] | undefined;
  readonly protectedApproved?: boolean | undefined;
  readonly gatePaths?: readonly string[] | undefined;
  readonly conflictPaths?: readonly string[] | undefined;
  readonly evidenceHash?: string | null | undefined;
  readonly unboundSteps?: readonly string[] | undefined;
  /** Paths that are new relative to the target, so adding a gate file cannot weaken one. */
  readonly addedPaths?: readonly string[] | undefined;
  /** Paths deleted by the change. Deleting a gate file is always tampering. */
  readonly deletedPaths?: readonly string[] | undefined;
  /** The landing builds the gates, so their edits are reviewed instead of hard-blocked. */
  readonly gateWork?: boolean | undefined;
  /** Verified environment facts the model must not contradict. */
  readonly context?: readonly string[] | undefined;
}

export interface MergeVerdict {
  readonly decision: "pass" | "block";
  readonly findings: readonly MergeFinding[];
  readonly model: string;
  readonly promptHash: string;
  readonly critiqueHash: string | null;
  readonly diffHash: string;
  readonly reviewedAt: number;
}

export interface MergeModel {
  review(prompt: string): Promise<unknown>;
  critique(prompt: string): Promise<unknown>;
  /** Refutes a reviewer finding with evidence, or upholds it. */
  adjudicate?(prompt: string): Promise<unknown>;
}

export interface MergeReviewOptions {
  readonly now: number;
  readonly model?: MergeModel;
  readonly modelName?: string;
  readonly db?: Database;
}

/** Files whose change a step may not smuggle past the referee. */
export const GATE_PATHS: readonly string[] = [
  ".github/workflows/ci.yml",
  ".github/protection.json",
  "scripts/ci-workflow.ts",
  "scripts/gate-checks.ts",
  "scripts/default-suite.ts",
  "scripts/merge-gate.ts",
  "scripts/protect-master.ts",
  "test/merge-referee.test.ts",
  "src/capabilities/enforcement/application/name-rules.ts",
  "src/capabilities/enforcement/application/project-scan.ts",
  "src/capabilities/enforcement/application/project-setup.ts",
  "src/capabilities/enforcement/application/run-check.ts",
  "src/capabilities/enforcement/application/syntax-scan.ts",
  "src/capabilities/enforcement/application/target-tree.ts",
  "src/capabilities/enforcement/application/test-run.ts",
  "src/capabilities/enforcement/application/trap-rules.ts",
  "src/capabilities/enforcement/application/type-check.ts",
  "src/capabilities/enforcement/application/typed-traps.ts",
  "src/capabilities/enforcement/domain/compiler-options.ts",
  "src/capabilities/enforcement/domain/project-rules.ts",
  "src/capabilities/enforcement/domain/rule-catalog.ts",
  "src/capabilities/enforcement/domain/verdict.ts",
];

export type { MergeFinding } from "#src/capabilities/truth/application/merge-findings.ts";
