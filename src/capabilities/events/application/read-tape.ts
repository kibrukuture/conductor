import type { Database } from "bun:sqlite";
import { parseJson } from "../../../shared/core";
import type { TapeEntry } from "../domain/event";

/** Maps the stored event tape of one session into projection items. */
export function readTape(db: Database, sessionId: string): TapeEntry[] {
  const rows = db
    .query("SELECT id, type, payload_json, received_at FROM events WHERE session_id = ? ORDER BY received_at, rowid")
    .all(sessionId) as { id: string; type: string; payload_json: string; received_at: number }[];
  return rows.map((row) => {
    const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
    const kind: TapeEntry["kind"] =
      row.type === "permission_requested" || row.type === "question_asked"
        ? "tool_call"
        : row.type === "turn_completed"
          ? "assistant"
          : "other";
    const text =
      typeof payload.summary === "string" ? payload.summary : `${row.type} ${JSON.stringify(payload).slice(0, 2000)}`;
    return {
      id: row.id,
      kind,
      text,
      toolName: typeof payload.tool === "string" ? payload.tool : undefined,
      exitCode: typeof payload.exitCode === "number" ? payload.exitCode : null,
      artifactPath: typeof payload.artifactPath === "string" ? payload.artifactPath : undefined,
      receivedAt: row.received_at,
    };
  });
}
