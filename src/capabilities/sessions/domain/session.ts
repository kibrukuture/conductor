import { z } from "zod";

const CLASSIFICATION_DECISION_LIST = [
  "ephemeral",
  "ask",
  "propose",
  "attached",
  "declined",
  "promoted",
  "detached",
  "disabled",
] as const;
export type ClassificationDecision = (typeof CLASSIFICATION_DECISION_LIST)[number];

const SESSION_MODE_LIST = ["off", "auto", "on"] as const;
export type SessionMode = (typeof SESSION_MODE_LIST)[number];

export const sessionRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  runtime: z.string(),
  runtime_session_id: z.string(),
  mode: z.enum(SESSION_MODE_LIST),
  classification_score: z.number().int().nullable(),
  classification_reasons_json: z.string().nullable(),
  classification_decision: z.enum(CLASSIFICATION_DECISION_LIST).nullable(),
  classification_request_hash: z.string().nullable(),
  classifier_version: z.string().nullable(),
  classified_at: z.number().int().nullable(),
  attached_at: z.number().int().nullable(),
  detached_at: z.number().int().nullable(),
  continuation_count: z.number().int(),
  last_continuation_at: z.number().int().nullable(),
  force_handoff_at: z.number().int().nullable(),
  canary_pending_at: z.number().int().nullable(),
  canary_expected_json: z.string().nullable(),
  thread_busy_since: z.number().int().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});
export type SessionRow = z.infer<typeof sessionRowSchema>;
