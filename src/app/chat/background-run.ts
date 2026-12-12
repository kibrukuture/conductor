import { z } from "zod";
import { CONDUCTOR_ARGV } from "#src/app/chat/conductor-argv.ts";
import { listUnfinishedIdeas } from "#src/capabilities/plans/index.ts";
import type { Conductor } from "#src/engine/service.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { isDaemonAlive } from "#src/telemetry/selfcheck.ts";

const sessionIdRowSchema = z.object({ runtime_session_id: z.string() });

/**
 * Starts `conductor run` on its own when orders are open and nobody builds
 * them. The chat is only a window: closing it, or the terminal, stops nothing.
 */
export function ensureBackgroundRun(conductor: Conductor): boolean {
  const root = conductor.workspaceRoot;
  if (conductor.isKilled() || listUnfinishedIdeas(conductor).length === 0 || isDaemonAlive(root)) return false;
  const run = Bun.spawn([...CONDUCTOR_ARGV, "run", "--quiet"], {
    cwd: root,
    env: process.env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
  run.unref();
  return true;
}

/** Stops the agent now. The work so far is kept, and resuming tries the step again. */
export async function stopWork(conductor: Conductor): Promise<void> {
  conductor.stop("the owner stopped it in the chat", "owner");
  const sessions = checkedRows(
    sessionIdRowSchema,
    conductor.db
      .query(
        `SELECT DISTINCT se.runtime_session_id FROM runs r JOIN sessions se ON se.id = r.session_id
         WHERE r.status = 'running'`,
      )
      .all(),
  );
  for (const session of sessions) await conductor.runtime.interrupt(session.runtime_session_id).catch(() => undefined);
}
