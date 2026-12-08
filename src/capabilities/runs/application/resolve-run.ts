import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import type { RunRow } from "#src/engine/rows.ts";

type RunLookup = Pick<RunPort, "selectRun" | "activeRunForSession">;

/** Resolves the run a runtime event belongs to: by idempotency key, then session. */
export function resolveRun(runLookup: RunLookup, payload: Record<string, unknown>): RunRow | null {
  const key = payload["idempotencyKey"];
  if (typeof key === "string") {
    const run = runLookup.selectRun(key);
    if (run) return run;
  }
  const sessionId = payload["sessionId"];
  if (typeof sessionId !== "string") return null;
  return runLookup.activeRunForSession(sessionId);
}
