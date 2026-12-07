import type { Database } from "bun:sqlite";
import type { RunPort } from "../capabilities/runs/application/port";
import {
  beginStepAttempt,
  countRunningRunsForWorkspace,
  finishRunCancelled,
  finishRunFailed,
  finishRunUncertain,
  getActiveRunForSession,
  getRun,
  listRuns,
  markRunRunning,
} from "../capabilities/runs/index";

/** Binds the run repository transitions the extracted lifecycle calls. */
export function createRunPort(db: Database): RunPort {
  return {
    beginAttempt: (input) => beginStepAttempt(db, input),
    markRunning: (runId, now) => markRunRunning(db, runId, now),
    activeRunForSession: (sessionId) => getActiveRunForSession(db, sessionId),
    runningForWorkspace: (workspaceId) => countRunningRunsForWorkspace(db, workspaceId),
    finishFailed: (runId, retryable, payload, now) => finishRunFailed(db, runId, retryable, payload, now),
    finishUncertain: (runId, now) => finishRunUncertain(db, runId, now),
    finishCancelled: (runId, now) => finishRunCancelled(db, runId, now),
    selectRun: (runId) => getRun(db, runId),
    selectRuns: (status) => listRuns(db, status),
  };
}
