import type { RunRow } from "../../../engine/rows";
import type { RunPort } from "./port";

type RunLookup = Pick<RunPort, "selectRun" | "activeRunForSession">;

/** Resolves the run a runtime event belongs to: by idempotency key, then session. */
export function resolveRun(runs: RunLookup, payload: Record<string, unknown>): RunRow | null {
  const key = payload.idempotencyKey;
  if (typeof key === "string") {
    const run = runs.selectRun(key);
    if (run) return run;
  }
  const sessionId = payload.sessionId;
  if (typeof sessionId !== "string") return null;
  return runs.activeRunForSession(sessionId);
}
