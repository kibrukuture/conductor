import type { Database } from "bun:sqlite";
import { type CalibrationReport, requireCalibration } from "#src/capabilities/truth/application/merge-calibration.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";

export interface PullRequestFacts {
  readonly number: number;
  readonly url: string;
  readonly headSha: string;
  readonly state: "open" | "closed" | "merged";
}

export interface CheckFacts {
  readonly name: string;
  readonly conclusion: string | null;
}

export interface ReviewFacts {
  readonly decision: "pass" | "block";
  readonly model: string;
  readonly promptHash: string;
  readonly diffHash: string;
}

export interface MergeProtection {
  readonly mergeQueue: "github" | "serialized-cas";
  readonly hasAdminBypass: boolean;
  readonly squash: boolean;
  readonly force: boolean;
  readonly delete: boolean;
}

export interface MergePort {
  protection(): Promise<MergeProtection>;
  ensurePullRequest(input: { head: string; base: string; title: string; body: string }): Promise<PullRequestFacts>;
  checks(input: { sha: string }): Promise<readonly CheckFacts[]>;
  reviewVerdict(input: { sha: string }): Promise<unknown>;
  enqueue(input: { number: number }): Promise<{ queueId: string }>;
  close(input: { number: number; comment: string }): Promise<void>;
}

export interface AutoMergeRequest {
  readonly port: MergePort;
  readonly db?: Database;
  readonly planId: string;
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly calibrationPath: string;
  readonly now: number;
  readonly maxCalibrationAgeMs: number;
  /** Required when the protection is serialized compare-and-swap. */
  readonly land?: (input: {
    branch: string;
    commit: string;
  }) => Promise<{ landed: boolean; commit?: string; reason?: string }>;
}

export type AutoMergeFailure = "calibration" | "protection" | "pull_request" | "checks" | "review" | "land";

export type AutoMergeOutcome =
  | {
      readonly status: "queued";
      readonly pr: PullRequestFacts;
      readonly queueId: string;
      readonly calibration: CalibrationReport;
      readonly checksHash: string;
      readonly reviewHash: string;
    }
  | {
      readonly status: "merged";
      readonly mode: "serialized-cas";
      readonly pr: PullRequestFacts;
      readonly mergeCommit: string;
      readonly calibration: CalibrationReport;
      readonly checksHash: string;
      readonly reviewHash: string;
    }
  | {
      readonly status: "blocked";
      readonly kind: AutoMergeFailure;
      readonly reason: string;
      readonly pr?: PullRequestFacts;
    };

const REQUIRED_CHECKS = ["gate", "ai-merge-review"] as const;

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

function parseReview(input: unknown): ReviewFacts | null {
  if (!isRecord(input)) return null;
  const decision = input["decision"];
  const model = input["model"];
  const promptHash = input["promptHash"];
  const diffHash = input["diffHash"];
  if (decision !== "pass" && decision !== "block") return null;
  if (typeof model !== "string" || typeof promptHash !== "string" || typeof diffHash !== "string") return null;
  return { decision, model, promptHash, diffHash };
}

function blocked(kind: AutoMergeFailure, reason: string, pullFacts?: PullRequestFacts): AutoMergeOutcome {
  return pullFacts === undefined
    ? { status: "blocked", kind, reason }
    : { status: "blocked", kind, reason, pr: pullFacts };
}

/**
 * Opens the PR, then queues or lands only when every required check and the
 * review verdict are green. A block never closes the PR; it stays open for a
 * repair plan to push a new head.
 */
export async function autoMerge(request: AutoMergeRequest): Promise<AutoMergeOutcome> {
  let protectionFacts: MergeProtection;
  try {
    protectionFacts = await request.port.protection();
  } catch (error) {
    return blocked("protection", `cannot read protection: ${String(error)}`);
  }
  if (protectionFacts.hasAdminBypass) return blocked("protection", "administrators can bypass the merge rules");
  if (protectionFacts.squash) return blocked("protection", "squash merge is enabled");
  if (protectionFacts.force) return blocked("protection", "force push is allowed");
  if (protectionFacts.delete) return blocked("protection", "branch deletion is allowed");

  let pullFacts: PullRequestFacts;
  try {
    pullFacts = await request.port.ensurePullRequest({
      head: request.branch,
      base: request.base,
      title: request.title,
      body: request.body,
    });
  } catch (error) {
    return blocked("pull_request", `cannot open the pull request: ${String(error)}`);
  }
  if (pullFacts.state !== "open") return blocked("pull_request", `pull request is ${pullFacts.state}`, pullFacts);

  let calibrationReport: CalibrationReport;
  try {
    calibrationReport = requireCalibration(request.calibrationPath, {
      now: request.now,
      maxAgeMs: request.maxCalibrationAgeMs,
      head: pullFacts.headSha,
    });
  } catch (error) {
    return blocked("calibration", String(error), pullFacts);
  }

  const checks = await request.port.checks({ sha: pullFacts.headSha });
  const required = REQUIRED_CHECKS.map((name) => checks.find((check) => check.name === name));
  const failed = required.filter((check) => check?.conclusion !== "success");
  if (failed.length > 0) {
    const names = failed.map((check, index) => `${REQUIRED_CHECKS[index]}=${check?.conclusion ?? "missing"}`);
    return blocked("checks", `required checks are not green: ${names.join(", ")}`, pullFacts);
  }
  const checksHash = sha256(JSON.stringify([...checks].sort((left, right) => left.name.localeCompare(right.name))));

  const reviewFacts = parseReview(await request.port.reviewVerdict({ sha: pullFacts.headSha }));
  if (!reviewFacts) return blocked("review", "the ai-merge-review verdict is missing or malformed", pullFacts);
  if (reviewFacts.decision !== "pass") return blocked("review", "the ai-merge-review verdict is block", pullFacts);
  const reviewHash = sha256(JSON.stringify(reviewFacts));

  if (protectionFacts.mergeQueue === "github") {
    const queued = await request.port.enqueue({ number: pullFacts.number });
    if (request.db) {
      appendTruthEvent(request.db, {
        stepId: null,
        runId: null,
        event: "plan.merge_queued",
        commitSha: pullFacts.headSha,
        payload: {
          planId: request.planId,
          branch: request.branch,
          base: request.base,
          pr: pullFacts.number,
          queueId: queued.queueId,
          checksHash,
          review: reviewFacts,
          reviewHash,
          calibrationHash: calibrationReport.caseHash,
        },
        now: request.now,
      });
    }
    return {
      status: "queued",
      pr: pullFacts,
      queueId: queued.queueId,
      calibration: calibrationReport,
      checksHash,
      reviewHash,
    };
  }

  if (!request.land) return blocked("land", "serialized merge needs a land function", pullFacts);
  const landOutcome = await request.land({ branch: request.branch, commit: pullFacts.headSha });
  if (!landOutcome.landed || !landOutcome.commit) {
    return blocked("land", landOutcome.reason ?? "the serialized landing failed", pullFacts);
  }
  await request.port.close({ number: pullFacts.number, comment: "Landed by serialized compare-and-swap." });
  if (request.db) {
    appendTruthEvent(request.db, {
      stepId: null,
      runId: null,
      event: "plan.auto_merged",
      commitSha: landOutcome.commit,
      payload: {
        planId: request.planId,
        branch: request.branch,
        base: request.base,
        pr: pullFacts.number,
        mergeCommit: landOutcome.commit,
        checksHash,
        review: reviewFacts,
        reviewHash,
        calibrationHash: calibrationReport.caseHash,
      },
      now: request.now,
    });
  }
  return {
    status: "merged",
    mode: "serialized-cas",
    pr: pullFacts,
    mergeCommit: landOutcome.commit,
    calibration: calibrationReport,
    checksHash,
    reviewHash,
  };
}
