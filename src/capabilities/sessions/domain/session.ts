export type ClassificationDecision =
  | "ephemeral"
  | "ask"
  | "propose"
  | "attached"
  | "declined"
  | "promoted"
  | "detached"
  | "disabled";

export type SessionMode = "off" | "auto" | "on";

export interface SessionRow {
  id: string;
  workspace_id: string;
  runtime: string;
  runtime_session_id: string;
  mode: SessionMode;
  classification_score: number | null;
  classification_reasons_json: string | null;
  classification_decision: ClassificationDecision | null;
  classification_request_hash: string | null;
  classifier_version: string | null;
  classified_at: number | null;
  attached_at: number | null;
  detached_at: number | null;
  continuation_count: number;
  last_continuation_at: number | null;
  force_handoff_at: number | null;
  canary_pending_at: number | null;
  canary_expected_json: string | null;
  thread_busy_since: number | null;
  created_at: number;
  updated_at: number;
}
