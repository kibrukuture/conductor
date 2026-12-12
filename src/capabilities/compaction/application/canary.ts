import type { Database } from "bun:sqlite";
import { z } from "zod";
import { checkCanary } from "#src/capabilities/compaction/application/compaction-canary.ts";
import { audit } from "#src/engine/domain.ts";
import type { RunRow } from "#src/engine/rows.ts";
import { getSession } from "#src/engine/store.ts";
import { mustExist, parseJson, row as rowOf } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";

const checkCanaryOutcomeRowSchema = z.object({ avg: z.number().nullable() });

/** The state a canary outcome reads. */
export interface CanaryHost {
  readonly db: Database;
}

/**
 * The canary reply is the direct evidence that the compacted context still
 * carries the task. A failure re-injects the handoff; either way the outcome
 * is recorded so the policy can be tuned from data.
 */
export function checkCanaryOutcome(host: CanaryHost, run: RunRow, payload: Record<string, unknown>, now: number): void {
  const session = getSession(host.db, run.session_id);
  if (!session?.canary_pending_at) return;
  const expected = parseJson<{
    goal: string;
    stepKey: string;
    acceptance: string;
    nextAction: string;
  } | null>(session.canary_expected_json, null);
  const summary = typeof payload["summary"] === "string" ? payload["summary"] : "";
  const canary: { isOk: boolean; wrongSections: string[] } = expected
    ? checkCanary(summary, expected)
    : { isOk: true, wrongSections: [] };
  const durationMs = run.started_at !== null ? now - run.started_at : null;
  const baseline = mustExist(
    checkedRow(
      checkCanaryOutcomeRowSchema,
      host.db
        .query(
          `SELECT AVG(ended_at - started_at) AS avg FROM (SELECT started_at, ended_at FROM runs
       WHERE session_id = ? AND status = 'succeeded' AND ended_at IS NOT NULL ORDER BY created_at DESC LIMIT 5)`,
        )
        .get(session.id),
    ),
    "row",
  );
  host.db
    .query("UPDATE sessions SET canary_pending_at = NULL, canary_expected_json = NULL, updated_at = ? WHERE id = ?")
    .run(now, session.id);
  if (canary.isOk) {
    audit(host.db, now, "system", "session.canary_passed", "session", session.id);
  } else {
    host.db.query("UPDATE sessions SET force_handoff_at = ? WHERE id = ?").run(now, session.id);
    audit(host.db, now, "system", "session.canary_failed", "session", session.id, undefined, {
      wrongSections: canary.wrongSections,
    });
  }
  audit(host.db, now, "system", "session.compaction_outcome", "session", session.id, undefined, {
    canaryPassed: canary.isOk,
    runDurationMs: durationMs,
    baselineAvgMs: baseline.avg,
    improved: durationMs !== null && baseline.avg !== null ? durationMs <= baseline.avg : null,
  });
}
