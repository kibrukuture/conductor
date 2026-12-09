import type { Database } from "bun:sqlite";
import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import {
  countRunningRunsForWorkspace,
  finishRunCancelled,
  finishRunFailed,
  finishRunUncertain,
  getActiveRunForSession,
  getRun,
  listRuns,
  markRunRunning,
  startStepAttempt,
} from "#src/capabilities/runs/index.ts";

/** Binds the run repository transitions the extracted lifecycle calls. */
export function createRunPort(db: Database): RunPort {
  return {
    beginAttempt: (input) => startStepAttempt(db, input),
    markRunning: (runId, now) => markRunRunning(db, runId, now),
    activeRunForSession: (sessionId) => getActiveRunForSession(db, sessionId),
    runningForWorkspace: (workspaceId) => countRunningRunsForWorkspace(db, workspaceId),
    finishFailed: (runId, isRetryable, payload, now) => finishRunFailed(db, runId, isRetryable, payload, now),
    finishUncertain: (runId, now) => finishRunUncertain(db, runId, now),
    finishCancelled: (runId, now, options) => finishRunCancelled(db, runId, now, options),
    selectRun: (runId) => getRun(db, runId),
    selectRuns: (status) => listRuns(db, status),
  };
}
