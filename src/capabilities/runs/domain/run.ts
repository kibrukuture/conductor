import { z } from "zod";

const RUN_STATUS_LIST = ["queued", "running", "succeeded", "failed", "uncertain", "cancelled"] as const;
export type RunStatus = (typeof RUN_STATUS_LIST)[number];

export const runRowSchema = z.object({
  id: z.string(),
  step_id: z.string(),
  session_id: z.string(),
  attempt: z.number().int(),
  status: z.enum(RUN_STATUS_LIST),
  started_at: z.number().int().nullable(),
  ended_at: z.number().int().nullable(),
  exit_code: z.number().int().nullable(),
  summary: z.string().nullable(),
  token_usage_json: z.string().nullable(),
  base_commit: z.string().nullable(),
  result_commit: z.string().nullable(),
  result_tree: z.string().nullable(),
  changed_paths_json: z.string().nullable(),
  evidence_hash: z.string().nullable(),
  evidence_path: z.string().nullable(),
  worktree_path: z.string().nullable(),
  no_code_change: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});
export type RunRow = z.infer<typeof runRowSchema>;

export const truthEventRowSchema = z.object({
  id: z.string(),
  step_id: z.string().nullable(),
  run_id: z.string().nullable(),
  event: z.string(),
  commit_sha: z.string().nullable(),
  tree_sha: z.string().nullable(),
  evidence_hash: z.string().nullable(),
  payload_json: z.string().nullable(),
  prev_hash: z.string().nullable(),
  hash: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type TruthEventRow = z.infer<typeof truthEventRowSchema>;
