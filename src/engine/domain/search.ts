import type { Database } from "bun:sqlite";
import { z } from "zod";
import { rows as rowsOf } from "#src/shared/core.ts";
import { checkedRows } from "#src/shared/schema.ts";

const searchIndexRowSchema = z.object({ kind: z.string(), entity_id: z.string(), snippet: z.string() });

export function indexFor(
  db: Database,
  kind: "event" | "plan" | "step" | "memory",
  entityId: string,
  text: string,
  now: number,
): void {
  db.query(
    `INSERT INTO search_index (kind, entity_id, text, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(kind, entity_id) DO UPDATE SET text = excluded.text`,
  ).run(kind, entityId, text, now);
}

/**
 * Turns arbitrary user text into safe FTS5: every token is a quoted phrase.
 * AND is precise (search); OR is permissive and ranked by bm25 (recall).
 */
export function sanitizeFtsQuery(query: string, operator: "AND" | "OR" = "AND"): string {
  return query
    .split(/\s+/)
    .map((token) => token.replace(/["*^():-]/g, "").trim())
    .filter(Boolean)
    .map((token) => `"${token}"`)
    .join(` ${operator} `);
}

export interface SearchHit {
  kind: string;
  entityId: string;
  snippet: string;
}

export function searchIndex(
  db: Database,
  query: string,
  options: { kind?: string | undefined; limit?: number | undefined } = {},
): SearchHit[] {
  const match = sanitizeFtsQuery(query);
  if (!match) return [];
  const limit = options.limit ?? 20;
  const rows = options.kind
    ? checkedRows(
        searchIndexRowSchema,
        db
          .query(
            `SELECT s.kind, s.entity_id, snippet(search_fts, 0, '[', ']', '...', 12) AS snippet
           FROM search_fts JOIN search_index s ON s.id = search_fts.rowid
           WHERE search_fts MATCH ? AND s.kind = ?
           ORDER BY bm25(search_fts) LIMIT ?`,
          )
          .all(match, options.kind, limit),
      )
    : checkedRows(
        searchIndexRowSchema,
        db
          .query(
            `SELECT s.kind, s.entity_id, snippet(search_fts, 0, '[', ']', '...', 12) AS snippet
           FROM search_fts JOIN search_index s ON s.id = search_fts.rowid
           WHERE search_fts MATCH ?
           ORDER BY bm25(search_fts) LIMIT ?`,
          )
          .all(match, limit),
      );
  return rows.map((row) => ({ kind: row.kind, entityId: row.entity_id, snippet: row.snippet }));
}

// ------------------------------------------------------------------ memory
