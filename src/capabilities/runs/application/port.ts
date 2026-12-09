import type { RunRow, RunStatus } from "#src/capabilities/runs/domain/run.ts";

/**
 * The run-repository transitions the extracted lifecycle needs. The engine
 * supplies one bound instance; the lifecycle never imports the adapter, so the
 * application layer stays inward-facing.
 */
export interface RunPort {
  beginAttempt(input: {
    stepId: string;
    sessionId: string;
    now: number;
    baseCommit?: string | null;
    baseKind?: "branch_merge_base" | "plan_base" | "workspace_head" | null;
  }): RunRow;
  markRunning(runId: string, now: number): RunRow;
  activeRunForSession(sessionId: string): RunRow | null;
  runningForWorkspace(workspaceId: string): number;
  finishFailed(runId: string, isRetryable: boolean, payload: Record<string, unknown>, now: number): void;
  finishUncertain(runId: string, now: number): void;
  finishCancelled(runId: string, now: number, options?: { restoreAttempt?: boolean }): void;
  selectRun(runId: string): RunRow | null;
  selectRuns(status?: RunStatus): RunRow[];
}
