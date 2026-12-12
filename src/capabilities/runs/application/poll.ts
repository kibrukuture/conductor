import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { RuntimeAdapter, RuntimeEvent, TrackedRun } from "#src/runtime/runtime.ts";
import { checkedRows } from "#src/shared/schema.ts";

const trackedRunRowSchema = z.object({ runId: z.string(), sessionId: z.string(), runtimeRunId: z.string().nullable() });

export async function pollRuntime(db: Database, runtime: RuntimeAdapter): Promise<RuntimeEvent[]> {
  if (!runtime.poll) return [];
  // Active runs come from the database, so a restarted process still watches
  // turns that the previous process dispatched.
  const trackedRuns = checkedRows(
    trackedRunRowSchema,
    db
      .query(
        `SELECT r.id AS runId, s.runtime_session_id AS sessionId,
         (SELECT a.result FROM attempts a WHERE a.run_id = r.id ORDER BY a.number DESC LIMIT 1) AS runtimeRunId
       FROM runs r JOIN sessions s ON s.id = r.session_id
       WHERE r.status IN ('running','queued','uncertain')
       UNION ALL
       -- A planning turn has no run row, but a restarted process must watch it too.
       SELECT p.id AS runId, s.runtime_session_id AS sessionId, p.run_id AS runtimeRunId
       FROM planning_requests p JOIN sessions s ON s.id = p.session_id
       WHERE p.status = 'pending' AND p.run_id IS NOT NULL`,
      )
      .all(),
  );
  return runtime.poll(
    trackedRuns.map(({ runtimeRunId, ...run }) => (runtimeRunId === null ? run : { ...run, runtimeRunId })),
  );
}
