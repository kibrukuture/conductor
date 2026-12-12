import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { TapeEntry } from "#src/capabilities/events/domain/event.ts";
import { parseJson, rows as rowsOf } from "#src/shared/core.ts";
import { checkedRows } from "#src/shared/schema.ts";

const readTapeRowSchema = z.object({
  id: z.string(),
  type: z.string(),
  payload_json: z.string(),
  received_at: z.number(),
});

/** The tape is a display, not the parser input; a long turn is visually bounded. */
export const TAPE_TEXT_LIMIT = 2000;

export function tapeText(type: string, payload: Record<string, unknown>): string {
  const raw = typeof payload["summary"] === "string" ? payload["summary"] : `${type} ${JSON.stringify(payload)}`;
  return raw.length > TAPE_TEXT_LIMIT ? `${raw.slice(0, TAPE_TEXT_LIMIT)}…` : raw;
}

/** Maps the stored event tape of one session into projection items. */
export function readTape(db: Database, sessionId: string): TapeEntry[] {
  const rows = checkedRows(
    readTapeRowSchema,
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
    const text = tapeText(row.type, payload);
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
