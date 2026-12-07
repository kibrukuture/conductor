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
  base_commit: string | null;
  result_commit: string | null;
  result_tree: string | null;
  changed_paths_json: string | null;
  evidence_hash: string | null;
  evidence_path: string | null;
  worktree_path: string | null;
  no_code_change: number;
  created_at: number;
  updated_at: number;
}

export interface TruthEventRow {
  id: string;
  step_id: string | null;
  run_id: string | null;
  event: string;
  commit_sha: string | null;
  tree_sha: string | null;
  evidence_hash: string | null;
  payload_json: string | null;
  prev_hash: string | null;
  hash: string;
  created_at: number;
  updated_at: number;
}
