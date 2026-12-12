import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  digestFor,
  type FailureKind,
  MAX_ATTEMPTS,
  type RepairDigest,
  ruleFor,
} from "#src/capabilities/plans/application/failure/classes.ts";
import { audit } from "#src/engine/domain.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

const requeueBlockedRepairsRowSchema = z.object({ id: z.string(), dispatch_blocked_json: z.string() });

/** A typed repair: the digest is machine-readable and lives with the step. */
export function requestRepair(
  db: Database,
  step: StepRow,
  kind: FailureKind,
  now: number,
  detail: { files?: readonly string[]; evidenceHashes?: readonly string[] } = {},
): RepairDigest {
  if (ruleFor(kind).isTerminal) throw new Error(`${kind} is terminal and cannot be repaired`);
  const digest = digestFor(kind, detail);
  tx(db, () => {
    db.query(
      "UPDATE steps SET status = 'repairing', max_attempts = max(max_attempts, ?), dispatch_blocked_json = ?, updated_at = ? WHERE id = ? AND status IN ('verifying','ready','running','repairing','blocked')",
    ).run(MAX_ATTEMPTS, JSON.stringify({ gate: "repair", digest, at: now }), now, step.id);
    db.query("UPDATE plans SET status = 'active', updated_at = ? WHERE id = ? AND status = 'blocked'").run(
      now,
      step.plan_id,
    );
    audit(db, now, "system", "step.repair_requested", "step", step.id, undefined, {
      kind,
      remedy: digest.remedy,
      files: digest.files,
      commands: digest.commands,
      postCondition: digest.postCondition,
      rung: "repair",
    });
  });
  return digest;
}

/**
 * A restart re-evaluates a blocked step that carries a satisfiable remedy, once
 * per daemon generation. The audit key is the idempotency token.
 */
export function requeueBlockedRepairs(db: Database, now: number, generation: string): number {
  return tx(db, () => {
    const blocked = checkedRows(
      requeueBlockedRepairsRowSchema,
      db
        .query(
          "SELECT id, dispatch_blocked_json FROM steps WHERE status = 'blocked' AND dispatch_blocked_json IS NOT NULL AND attempt_count < 4",
        )
        .all(),
    );
    let requeueCount = 0;
    for (const step of blocked) {
      if (!step.dispatch_blocked_json.includes('"repair"')) continue;
      const key = `restart:${generation}:${step.id}`;
      const seen = db
        .query("SELECT id FROM audit_log WHERE action = 'step.restart_requeued' AND after_json LIKE ?")
        .get(`%${key}%`);
      if (seen) continue;
      const changed = db
        .query("UPDATE steps SET status = 'ready', updated_at = ? WHERE id = ? AND status = 'blocked'")
        .run(now, step.id).changes;
      if (changed !== 1) continue;
      audit(db, now, "system", "step.restart_requeued", "step", step.id, undefined, { key, generation });
      requeueCount += 1;
    }
    return requeueCount;
  });
}
