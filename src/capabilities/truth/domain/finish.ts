import type { Database } from "bun:sqlite";

/** The finish contract types: what a refusal is and what a PR looks like. */

export type FinishFailure =
  | "not_found"
  | "incomplete"
  | "gate_not_passed"
  | "branch_missing"
  | "moved"
  | "gate_pending"
  | "gate_failed"
  | "unmerged"
  | "push_failed"
  | "branch_delete";

export interface OpenPullRequest {
  readonly number: number;
  readonly headSha: string;
  readonly url: string;
}

export interface MergedPullRequest {
  readonly commit: string;
  readonly head: string;
  readonly number: number;
  readonly url: string;
}

export interface FinishPullRequestPort {
  openOrFind(input: {
    readonly branch: string;
    readonly base: string;
    readonly headSha: string;
    readonly title: string;
    readonly body: string;
  }): Promise<OpenPullRequest>;
  /** A pull request already merged for this branch, so a retry records it. */
  findMerged?(branch: string): Promise<MergedPullRequest | null>;
  gateState(prNumber: number): Promise<"pending" | "success" | "failure">;
  /** The gate run URL and start time, when the provider exposes them. */
  gateDetail?(prNumber: number): Promise<FinishGateDetail | null>;
  merge(prNumber: number, headSha: string): Promise<string>;
  deleteBranch(branch: string): Promise<void>;
}

export interface FinishPorts {
  readonly port: FinishPullRequestPort;
  readonly repo: FinishRepo;
}

export interface FinishRepo {
  fetch?(): void;
  /** Fast-forward the local base to origin/<base> after a merge. */
  syncBase?(base: string): void;
  pushBranch(branch: string): void;
  branchHead(branch: string): string | null;
  isAncestor(commit: string, base: string): boolean;
  deleteLocal(branch: string, base?: string): void;
}

export interface FinishGateDetail {
  readonly status: "pending" | "success" | "failure";
  readonly runUrl: string | null;
  readonly startedAt: number | null;
}

export type FinishDisposition = "transient" | "permanent";

/** A deterministic refusal; every other finish failure may be retried. */
const PERMANENT_FAILURES = new Set<FinishFailure>([
  "not_found",
  "incomplete",
  "gate_not_passed",
  "branch_missing",
  "moved",
  "gate_failed",
]);

const CREDENTIAL_ERROR = /credential|authentication|authorization|permission|denied|\b40[13]\b/i;

/**
 * Classifies a finish failure. A push that failed on a missing credential is
 * permanent; a network, 5xx or retryable push is transient. A gate failure is
 * deterministic here and is permanent.
 */
export function classifyFinishFailure(kind: FinishFailure, reason: string): FinishDisposition {
  if (CREDENTIAL_ERROR.test(reason)) return "permanent";
  return PERMANENT_FAILURES.has(kind) ? "permanent" : "transient";
}

/** A visible retry interval: 15s doubling per minute of waiting, capped at 8m. */
export function finishRetryDelayMs(startedAt: number | null, now: number): number {
  const elapsedMs = startedAt === null ? 0 : Math.max(0, now - startedAt);
  const stepIndex = Math.min(4, Math.floor(elapsedMs / 60_000));
  return Math.min(8 * 60_000, 15_000 * 2 ** stepIndex);
}

export interface FinishRequest {
  readonly db: Database;
  readonly planId: string;
  readonly now: number;
  readonly baseRef?: string | undefined;
  readonly port: FinishPullRequestPort;
  readonly repo: FinishRepo;
  /** Whether this process checked the commit itself. What the database says about it lands nothing. */
  readonly isProven: (commit: string) => boolean;
  readonly waitMs?: number | undefined;
  readonly pollMs?: number | undefined;
}

export type FinishOutcome =
  | {
      readonly merged: true;
      readonly head: string;
      readonly mergeCommit: string;
      readonly prNumber: number;
      readonly url: string;
      readonly isBranchDeleted: boolean;
    }
  | { readonly merged: false; readonly kind: FinishFailure; readonly reason: string };
