import { z } from "zod";
import type { FinishOutcome, FinishRequest } from "#src/capabilities/truth/domain/finish.ts";
import { readMergeEvent, setPlanFinishStatus } from "#src/engine/domain/plan-status.ts";
import { evaluatePlan, recordFinishMerge, recordFinishNoChange } from "#src/engine/domain.ts";
import { row as rowOf } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";

const completeRecordedFinishRowSchema = z.object({ finish_status: z.string() });

/**
 * A merge an earlier finish attempt recorded is the authority: the retry
 * completes from it instead of pushing, opening or merging again. The event
 * says whether the branch landed with a diff or with no change at all.
 */
export function completeRecordedFinish(request: FinishRequest, planId: string): FinishOutcome | null {
  const recorded = readMergeEvent(request.db, planId);
  if (!recorded) return null;
  if (recorded.isNoChange) {
    recordFinishNoChange(request.db, planId, recorded.head, request.now);
  } else {
    recordFinishMerge(
      request.db,
      planId,
      { number: recorded.prNumber, url: recorded.url, headSha: recorded.head },
      recorded.mergeCommit,
      request.now,
    );
  }
  const record = checkedRow(
    completeRecordedFinishRowSchema,
    request.db.query("SELECT finish_status FROM plan_finish WHERE plan_id = ?").get(planId),
  );
  if (record?.finish_status === "none") setPlanFinishStatus(request.db, planId, "pending", request.now);
  setPlanFinishStatus(request.db, planId, "merged", request.now);
  evaluatePlan(request.db, planId, request.now);
  return {
    merged: true,
    head: recorded.head,
    mergeCommit: recorded.mergeCommit,
    prNumber: recorded.prNumber,
    url: recorded.url,
    isBranchDeleted: true,
  };
}
