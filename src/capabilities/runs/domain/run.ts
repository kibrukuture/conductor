export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "uncertain" | "cancelled";

export interface RunRow {
  id: string;
  step_id: string;
  session_id: string;
  attempt: number;
  status: RunStatus;
  started_at: number | null;
  ended_at: number | null;
  exit_code: number | null;
  summary: string | null;
  token_usage_json: string | null;
  created_at: number;
  updated_at: number;
}
