import type { Database } from "bun:sqlite";
import { acquireLease, getActiveLease } from "#src/capabilities/leases/index.ts";
import { audit, getWorkspace, pausePlan } from "#src/engine/domain.ts";
import { getSession, listPlans } from "#src/engine/store.ts";
import { type ConnectionHealth, threadHealthId } from "#src/runtime/health.ts";
import type { RuntimeAdapter, RuntimeSession } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { ConductorError, row as rowOf } from "#src/shared/core.ts";

/** The state a lost-session repair reads. */
export interface RematerializeHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly ownerId: string;
  readonly health: ConnectionHealth;
}

/** Whether Conductor left this exact conversation behind because its turn could not be stopped. */
function isAbandoned(db: Database, sessionId: string, runtimeSessionId: string): boolean {
  return (
    rowOf(
      db
        .query(
          `SELECT 1 FROM audit_log WHERE action = 'session.thread_abandoned' AND entity_type = 'session'
             AND entity_id = ? AND json_extract(after_json, '$.runtimeSessionId') = ? LIMIT 1`,
        )
        .get(sessionId, runtimeSessionId),
    ) !== null
  );
}

/**
 * Replaces a runtime session that no longer exists, or one left behind. The plan and the step are
 * in every prompt and the code is in git, so the new session has what it needs.
 * A runtime that cannot create one now is tried again on the next pass; it
 * never stops the tick or the other plans.
 */
export async function rematerializeLostSessions(
  host: RematerializeHost,
): Promise<{ replaced: number; paused: number }> {
  const now = host.now;
  let replaced = 0;
  let paused = 0;
  for (const plan of listPlans(host.db, "active")) {
    const session = getSession(host.db, plan.session_id);
    if (!session?.attached_at || session.detached_at) continue;
    const adapter = host.runtimes[session.runtime] ?? host.runtime;
    if (!isAbandoned(host.db, session.id, session.runtime_session_id)) {
      try {
        await adapter.getSession(session.runtime_session_id);
        continue; // live, never replace
      } catch (error) {
        if (!(error instanceof ConductorError) || error.code !== "not_found") continue;
      }
    }
    if (!adapter.createSession) {
      pausePlan(host.db, plan.id, now, "runtime session lost");
      paused++;
      continue;
    }
    const workspace = getWorkspace(host.db, session.workspace_id);
    if (!workspace) continue;
    let replacementSession: RuntimeSession;
    try {
      replacementSession = await adapter.createSession(
        { id: workspace.id, rootPath: workspace.root_path },
        {
          title: `Conductor reattach: ${plan.title}`,
          message: "Reply with exactly: ready. Conductor sends the plan and your step in the next message.",
        },
      );
    } catch (error) {
      audit(host.db, now, "system", "session.rematerialize_failed", "session", session.id, undefined, {
        planId: plan.id,
        error: String(error).slice(0, 300),
      });
      continue;
    }
    host.db
      .query("UPDATE sessions SET runtime_session_id = ?, updated_at = ? WHERE id = ?")
      .run(replacementSession.id, now, session.id);
    host.health.recordSuccess(threadHealthId(session.id), now);
    const lease = getActiveLease(host.db, session.id);
    if (lease) {
      host.db.query("UPDATE leases SET released_at = ?, updated_at = ? WHERE id = ?").run(now, now, lease.id);
    }
    acquireLease(host.db, {
      sessionId: session.id,
      ownerId: host.ownerId,
      ttlMs: host.config.daemon.leaseTtlMs,
      now,
    });
    audit(
      host.db,
      now,
      "system",
      "session.rematerialized",
      "session",
      session.id,
      {
        runtimeSessionId: session.runtime_session_id,
      },
      { runtimeSessionId: replacementSession.id, planId: plan.id },
    );
    replaced++;
  }
  return { replaced, paused };
}
