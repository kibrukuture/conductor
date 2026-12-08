export interface EventRow {
  id: string;
  source: string;
  source_event_id: string;
  type: string;
  payload_json: string;
  received_at: number;
  processed_at: number | null;
  dedupe_key: string;
  status: "pending" | "processing" | "processed" | "failed";
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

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
