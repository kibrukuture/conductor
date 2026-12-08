import type { Database } from "bun:sqlite";
import type { TapeEntry } from "#src/capabilities/events/domain/event.ts";
import { parseJson, rows as rowsOf } from "#src/shared/core.ts";

/** Maps the stored event tape of one session into projection items. */
export function readTape(db: Database, sessionId: string): TapeEntry[] {
  const rows = rowsOf<{ id: string; type: string; payload_json: string; received_at: number }>(
    db
      .query("SELECT id, type, payload_json, received_at FROM events WHERE session_id = ? ORDER BY received_at, rowid")
      .all(sessionId),
  );
  return rows.map((row) => {
    const payload = parseJson<Record<string, unknown>>(row.payload_json, {});
    const kind: TapeEntry["kind"] =
      row.type === "permission_requested" || row.type === "question_asked"
        ? "tool_call"
        : row.type === "turn_completed"
          ? "assistant"
          : "other";
    const text =
      typeof payload["summary"] === "string"
        ? payload["summary"]
        : `${row.type} ${JSON.stringify(payload).slice(0, 2000)}`;
    return {
      id: row.id,
      kind,
      text,
      toolName: typeof payload["tool"] === "string" ? payload["tool"] : undefined,
      exitCode: typeof payload["exitCode"] === "number" ? payload["exitCode"] : null,
      artifactPath: typeof payload["artifactPath"] === "string" ? payload["artifactPath"] : undefined,
      receivedAt: row.received_at,
    };
  });
}
