import type { Database } from "bun:sqlite";
import type { SessionRow, StepRow } from "#src/engine/rows.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import { row as rowOf } from "#src/shared/core.ts";

/** The runtime registry the target resolution reads. */
export interface RunTargetHost {
  readonly db: Database;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
}

/**
 * Resolves the runtime and session a step runs in. A step may name a runtime;
 * otherwise it uses the plan's session runtime. A workspace can hold one
 * session per runtime, so a different runtime means a different session.
 */
export function resolveTarget(
  host: RunTargetHost,
  step: StepRow,
  session: SessionRow,
): { adapter: RuntimeAdapter; target: SessionRow } | { error: string } {
  const runtimeName = step.runtime ?? session.runtime;
  const adapter = host.runtimes[runtimeName] ?? (host.runtime.id === runtimeName ? host.runtime : null);
  if (!adapter) return { error: `unknown runtime: ${runtimeName}` };
  if (runtimeName === session.runtime) return { adapter, target: session };
  const target = rowOf<SessionRow>(
    host.db
      .query(
        "SELECT * FROM sessions WHERE workspace_id = ? AND runtime = ? AND detached_at IS NULL ORDER BY created_at LIMIT 1",
      )
      .get(session.workspace_id, runtimeName),
  );
  if (!target) return { error: `no session for runtime ${runtimeName} in this workspace` };
  return { adapter, target };
}
