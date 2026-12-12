import type { Database } from "bun:sqlite";
import { z } from "zod";
import { keptStepKeyList } from "#src/capabilities/plans/index.ts";
import type { LandedPorts, LandedResult } from "#src/capabilities/steward/domain/landed.ts";
import { asRecord, parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

const versionDiffRowSchema = z.object({ diff_json: z.string().nullable() });

const keptStepRowSchema = z.object({ status: z.string() });

const mergeEventRowSchema = z.object({ payload_json: z.string().nullable() });

const planFactsSchema = z.object({
  id: z.string(),
  status: z.string(),
  final_check_status: z.string(),
  version: z.number(),
  branch: z.string().nullable(),
  base_commit: z.string().nullable(),
  finish_plan_id: z.string().nullable(),
  finish_status: z.string().nullable(),
  finish_pr_json: z.string().nullable(),
  finish_merge_commit: z.string().nullable(),
  finish_merged_at: z.number().nullable(),
  finish_branch_deleted_at: z.number().nullable(),
});

type PlanFacts = z.infer<typeof planFactsSchema>;

const stepFactsSchema = z.object({ key: z.string(), status: z.string() });

type StepFacts = z.infer<typeof stepFactsSchema>;

const FINISHED_STEP_STATUSES = new Set(["done", "cancelled"]);

/**
 * True only when every finish fact, the merge event, the current-version steps,
 * the merge's ancestry, the deleted branch and the pull request state agree.
 * The finish record is the authority; a missingFacts merge commit is reported and
 * nothing is inferred from the pull request, even when GitHub knows the merge.
 * This function never writes.
 */
export async function isPlanLanded(
  db: Database,
  ports: LandedPorts,
  planId: string,
  baseRef = "master",
): Promise<LandedResult> {
  const plan = checkedRow(
    planFactsSchema,
    db
      .query(
        `SELECT p.id, p.status, p.final_check_status, p.version, p.branch, p.base_commit,
                f.plan_id AS finish_plan_id, f.finish_status, f.finish_pr_json,
                f.finish_merge_commit, f.finish_merged_at, f.finish_branch_deleted_at
         FROM plans p
         LEFT JOIN plan_finish f ON f.plan_id = p.id
         WHERE p.id = ?`,
      )
      .get(planId),
  );
  if (!plan) return { landed: false, missing: ["plan"] };

  const missingFacts: string[] = [];
  if (plan.status !== "done") missingFacts.push("status");
  if (plan.final_check_status !== "passed") missingFacts.push("final_check");

  let mergeCommit: string | null = null;
  if (plan.finish_plan_id === null) {
    missingFacts.push("finish_record");
  } else {
    if (plan.finish_status !== "merged") missingFacts.push("finish_status");
    if (!plan.finish_merge_commit) missingFacts.push("finish_merge_commit");
    else mergeCommit = plan.finish_merge_commit;
    if (plan.finish_merged_at === null) missingFacts.push("finish_merged_at");
    if (plan.finish_branch_deleted_at === null) missingFacts.push("finish_branch_deleted_at");
  }
  if (!plan.branch) missingFacts.push("branch");
  if (!plan.base_commit) missingFacts.push("base_commit");

  const steps = checkedRows(
    stepFactsSchema,
    db
      .query("SELECT key, status FROM steps WHERE plan_id = ? AND plan_version = ? ORDER BY created_at, key")
      .all(planId, plan.version),
  );
  if (steps.length === 0) missingFacts.push("steps");
  for (const step of steps) {
    if (!FINISHED_STEP_STATUSES.has(step.status)) missingFacts.push(`step_status:${step.key}`);
  }

  // A revised plan carries its earlier done steps in the version diff. They
  // stay part of the landed proof even though they are not rows in the current
  // version, and a kept key that is not done or cancelled is a missing fact.
  const versionRow = checkedRow(
    versionDiffRowSchema,
    db.query("SELECT diff_json FROM plan_versions WHERE plan_id = ? AND version = ?").get(planId, plan.version),
  );
  for (const key of keptStepKeyList(versionRow?.diff_json ?? null)) {
    const keptStep = checkedRow(
      keptStepRowSchema,
      db
        .query(
          `SELECT status FROM steps WHERE plan_id = ? AND key = ? AND plan_version < ?
           ORDER BY plan_version DESC LIMIT 1`,
        )
        .get(planId, key, plan.version),
    );
    if (!keptStep) missingFacts.push(`kept_step:${key}`);
    else if (!FINISHED_STEP_STATUSES.has(keptStep.status)) missingFacts.push(`kept_step_status:${key}`);
  }

  // The finish record is the authority. Without its merge commit there is no
  // fact to compare, so the predicate reports that and never reads the PR.
  if (!mergeCommit) return { landed: false, missing: missingFacts };

  let isNoChange = false;
  const event = checkedRow(
    mergeEventRowSchema,
    db
      .query(
        `SELECT payload_json FROM truth_events
         WHERE event = 'plan.merged' AND json_extract(payload_json, '$.planId') = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(planId),
  );
  if (!event) {
    missingFacts.push("merge_event");
  } else {
    const payload: unknown = parseJson<unknown>(event.payload_json, null);
    const record = asRecord(payload);
    const eventCommit = record && typeof record["mergeCommit"] === "string" ? record["mergeCommit"].trim() : "";
    isNoChange = record !== null && record["isNoChange"] === true;
    if (!eventCommit) missingFacts.push("merge_event_commit");
    else if (eventCommit !== mergeCommit) missingFacts.push("merge_event_mismatch");
  }

  const base = baseRef.trim() || "master";
  if (plan.base_commit && !ports.isAncestor(mergeCommit, `origin/${base}`)) {
    missingFacts.push("merge_not_ancestor");
  }

  // A branch with no base is not a repository plan: there is no merge to prove,
  // so no git or gh call is made and no pull request is expected.
  if (plan.base_commit && plan.branch) {
    if (ports.localBranchExists(plan.branch)) missingFacts.push("local_branch");
    if (ports.originBranchExists(plan.branch)) missingFacts.push("origin_branch");

    const openPullRequest = await ports.findOpenPr(plan.branch);
    if (openPullRequest) missingFacts.push("open_pull_request");

    // A no-change landing has no pull request on purpose: the branch added no
    // commit, the truth event says so, and the merge commit is the branch head.
    // That is a complete landing, not a missing fact.
    if (!isNoChange) {
      const pullRequest: unknown = parseJson<unknown>(plan.finish_pr_json, null);
      const pullRequestRecord = asRecord(pullRequest);
      const state =
        pullRequestRecord && typeof pullRequestRecord["state"] === "string" ? pullRequestRecord["state"] : null;
      if (state !== null) {
        if (state !== "merged") missingFacts.push("finish_pull_request");
      } else {
        const mergedPullRequest = await ports.findMergedPr(plan.branch);
        if (!mergedPullRequest) missingFacts.push("pull_request");
      }
    }
  }

  return { landed: missingFacts.length === 0, missing: missingFacts };
}
