import type { Database } from "bun:sqlite";
import { z } from "zod";
import { row as rowOf, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

const readVerdictRowSchema = z.object({ passed: z.number() });

export interface VerdictKey {
  readonly stepId: string;
  readonly runId: string;
  readonly resultCommit: string;
  readonly evidenceHash: string;
}

/**
 * A passed verdict is keyed by the exact run, result commit and evidence hash.
 * A second verification of the same evidence returns it without executing the
 * acceptance; a changed commit or hash is a different key and runs again.
 */
export function readVerdict(db: Database, key: VerdictKey): boolean | null {
  const row = checkedRow(
    readVerdictRowSchema,
    db
      .query(
        "SELECT passed FROM step_verdicts WHERE step_id = ? AND run_id = ? AND result_commit = ? AND evidence_hash = ?",
      )
      .get(key.stepId, key.runId, key.resultCommit, key.evidenceHash),
  );
  return row ? row.passed === 1 : null;
}

export function recordVerdict(db: Database, key: VerdictKey, now: number, output?: string): void {
  tx(db, () => {
    db.query(
      `INSERT INTO step_verdicts
       (id, step_id, run_id, result_commit, evidence_hash, passed, summary, output, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?, ?)
       ON CONFLICT(step_id, run_id, result_commit, evidence_hash) DO NOTHING`,
    ).run(ulid(now), key.stepId, key.runId, key.resultCommit, key.evidenceHash, output ?? null, now, now);
  });
}
