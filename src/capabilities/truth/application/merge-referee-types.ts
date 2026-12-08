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
  readonly secrets?: readonly MergeSecret[];
  readonly protectedPaths?: readonly string[];
  readonly protectedApproved?: boolean;
  readonly gatePaths?: readonly string[];
  readonly conflictPaths?: readonly string[];
  readonly evidenceHash?: string | null;
  readonly unboundSteps?: readonly string[];
  /** Paths that are new relative to the target, so adding a gate file cannot weaken one. */
  readonly addedPaths?: readonly string[];
  /** Paths deleted by the change. Deleting a gate file is always tampering. */
  readonly deletedPaths?: readonly string[];
  /** The landing builds the gates, so their edits are reviewed instead of hard-blocked. */
  readonly gateWork?: boolean;
  /** Verified environment facts the model must not contradict. */
  readonly context?: readonly string[];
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
  "eslint-suppressions.json",
  "naming-baseline.json",
  "naming-vocabulary.json",
  "scripts/assertions.ts",
  "scripts/ci-workflow.ts",
  "scripts/imports.ts",
  "scripts/naming-rules.ts",
  "scripts/naming.ts",
  "scripts/protect-master.ts",
  "scripts/structure.ts",
  "structure-baseline.json",
  "scripts/cohesion.ts",
  "test/merge-referee.test.ts",
  "scripts/schemas.ts",
  "tsconfig.strict-baseline.json",
  "tsconfig.strict.json",
];

export type { MergeFinding } from "#src/capabilities/truth/application/merge-findings.ts";
