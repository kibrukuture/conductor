import type { Database } from "bun:sqlite";
import { audit } from "#src/engine/domain.ts";
import { sessionRowSchema } from "#src/engine/rows.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import type { Logger } from "#src/shared/logging.ts";
import { checkedRows } from "#src/shared/schema.ts";

/** The state a context-pressure pass reads. */
export interface PressureHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  now(): number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly workspaceRoot: string;
  readonly logger: Logger;
  activeRunForSession(sessionId: string): { id: string } | null;
}

export async function checkContextPressure(host: PressureHost): Promise<number> {
  const sessions = checkedRows(
    sessionRowSchema,
    host.db
      .query(
        `SELECT s.* FROM sessions s
       WHERE s.attached_at IS NOT NULL AND s.detached_at IS NULL
         AND EXISTS (SELECT 1 FROM plans p WHERE p.session_id = s.id AND p.status = 'active')`,
      )
      .all(),
  );
  const ratio = host.config.contextPressureRatio;
  const now = host.now();
  let flagged = 0;
  for (const session of sessions) {
    let usage: { tokens: number; limit?: number | undefined } | null = null;
    if (host.runtime.contextUsage) {
      try {
        usage = await host.runtime.contextUsage(session.runtime_session_id);
      } catch {
        continue;
      }
    }
    if (typeof usage?.limit !== "number" || usage.limit <= 0) continue;
    const measured = usage.tokens / usage.limit;
    if (session.force_handoff_at !== null) continue;
    if (measured < ratio) continue;
    host.db.query("UPDATE sessions SET force_handoff_at = ?, updated_at = ? WHERE id = ?").run(now, now, session.id);
    audit(host.db, now, "system", "session.context_pressure", "session", session.id, undefined, {
      tokens: usage.tokens,
      limit: usage.limit,
      ratio,
    });
    flagged++;
  }
  return flagged;
}
