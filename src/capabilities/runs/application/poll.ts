import type { Database } from "bun:sqlite";
import type { RuntimeAdapter, RuntimeEvent, TrackedRun } from "#src/runtime/runtime.ts";
import { rows as rowsOf } from "#src/shared/core.ts";

export async function pollRuntime(db: Database, runtime: RuntimeAdapter): Promise<RuntimeEvent[]> {
  if (!runtime.poll) return [];
  // Active runs come from the database, so a restarted process still watches
  // turns that the previous process dispatched.
  const trackedRuns = rowsOf<TrackedRun>(
    db
      .query(
        `SELECT r.id AS runId, s.runtime_session_id AS sessionId,
         (SELECT a.result FROM attempts a WHERE a.run_id = r.id ORDER BY a.number DESC LIMIT 1) AS runtimeRunId
       FROM runs r JOIN sessions s ON s.id = r.session_id
       WHERE r.status IN ('running','queued','uncertain')`,
      )
      .all(),
  );
  return runtime.poll(trackedRuns);
}
