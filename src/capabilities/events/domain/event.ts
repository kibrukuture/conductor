import { z } from "zod";

export const eventRowSchema = z.object({
  id: z.string(),
  source: z.string(),
  source_event_id: z.string(),
  type: z.string(),
  payload_json: z.string(),
  received_at: z.number().int(),
  processed_at: z.number().int().nullable(),
  dedupe_key: z.string(),
  status: z.enum(["pending", "processing", "processed", "failed"]),
  attempts: z.number().int(),
  last_error: z.string().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});
export type EventRow = z.infer<typeof eventRowSchema>;

/** One projection item read from the session event tape. */
export interface TapeEntry {
  id: string;
  kind: "user" | "assistant" | "tool_call" | "tool_result" | "other";
  text: string;
  toolName?: string | undefined;
  exitCode?: number | null | undefined;
  artifactPath?: string | undefined;
  createdAt?: number | undefined;
  receivedAt?: number | undefined;
}
