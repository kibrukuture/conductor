import type { Database } from "bun:sqlite";
import type { ApprovalRow } from "../../../domain";
import { ConductorError, hashString } from "../../../shared/core";
import { clearTokenHash, selectByTokenHash } from "../adapters/approval-repository";

/** Consumes a one-time approval token, or throws policy_denied. */
export function consumeApprovalToken(db: Database, token: string, kinds: string[], now: number): ApprovalRow {
  const row = selectByTokenHash(db, hashString(token), now);
  if (!row || !kinds.includes(row.kind)) {
    throw new ConductorError("approval_required", "a valid approval token is required for this action");
  }
  clearTokenHash(db, row.id, now);
  return row;
}
