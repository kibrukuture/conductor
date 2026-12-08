import type { Database } from "bun:sqlite";
import { clearTokenHash, selectByTokenHash } from "#src/capabilities/approvals/application/approval-store.ts";
import type { ApprovalRow } from "#src/engine/domain.ts";
import { ConductorError, hashString } from "#src/shared/core.ts";

/** Consumes a one-time approval token, or throws policy_denied. */
export function consumeApprovalToken(db: Database, token: string, kinds: string[], now: number): ApprovalRow {
  const row = selectByTokenHash(db, hashString(token), now);
  if (!row || !kinds.includes(row.kind)) {
    throw new ConductorError("approval_required", "a valid approval token is required for this action");
  }
  clearTokenHash(db, row.id, now);
  return row;
}
