import type { Database } from "bun:sqlite";
import { insertApproval, selectApproval } from "#src/capabilities/approvals/application/approval-store.ts";
import { type ApprovalRow, audit } from "#src/engine/domain.ts";
import { mustExist, toJson, ulid } from "#src/shared/core.ts";

export function createApproval(
  db: Database,
  input: {
    sessionId?: string | null;
    planId?: string | null;
    stepId?: string | null;
    runId?: string | null;
    kind: string;
    payload: unknown;
    channel: string;
    expiresAt: number;
    tokenHash?: string | null;
    now: number;
  },
): ApprovalRow {
  const id = ulid();
  insertApproval(db, {
    id,
    sessionId: input.sessionId ?? null,
    planId: input.planId ?? null,
    stepId: input.stepId ?? null,
    runId: input.runId ?? null,
    kind: input.kind,
    payloadJson: toJson(input.payload),
    channel: input.channel,
    tokenHash: input.tokenHash ?? null,
    now: input.now,
    expiresAt: input.expiresAt,
  });
  audit(db, input.now, "system", "approval.requested", "approval", id, undefined, { kind: input.kind });
  return mustExist(selectApproval(db, id), "row");
}
