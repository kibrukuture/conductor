import type { Database } from "bun:sqlite";
import { sanitizeFtsQuery } from "#src/engine/domain/search.ts";
import { toJson, ulid } from "#src/shared/core.ts";

export interface MemoryRow {
  id: string;
  workspace_id: string;
  plan_id: string | null;
  kind: string;
  text: string;
  tags_json: string;
  created_at: number;
  updated_at: number;
}

export interface MemoryHit {
  id: string;
  kind: string;
  text: string;
  planId: string | null;
  snippet: string;
}

export function remember(
  db: Database,
  input: { workspaceId: string; planId?: string | null; kind: string; text: string; tags?: string[]; now: number },
): MemoryRow {
  const id = ulid();
  db.query(
    `INSERT INTO memories (id, workspace_id, plan_id, kind, text, tags_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.workspaceId,
    input.planId ?? null,
    input.kind,
    input.text,
    toJson(input.tags ?? []),
    input.now,
    input.now,
  );
  return db.query("SELECT * FROM memories WHERE id = ?").get(id) as MemoryRow;
}

const RECALL_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "for",
  "to",
  "of",
  "in",
  "on",
  "with",
  "is",
  "are",
  "be",
  "by",
  "from",
  "as",
  "it",
  "this",
  "that",
  "at",
  "must",
  "should",
  "do",
  "does",
  "not",
  "no",
  "use",
  "uses",
  "using",
  "can",
  "will",
  "into",
  "when",
  "then",
  "than",
  "so",
  "if",
  "all",
  "any",
  "each",
  "every",
  "its",
  "our",
  "your",
  "their",
]);

/** Recall is permissive but ignores words that would match everything. */
export function recallQuery(text: string): string {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((token) => token.length > 2 && !RECALL_STOPWORDS.has(token));
  return sanitizeFtsQuery([...new Set(tokens)].join(" "), "OR");
}

export function recall(db: Database, query: string, options: { workspaceId: string; limit?: number }): MemoryHit[] {
  const match = recallQuery(query);
  if (!match) return [];
  const rows = db
    .query(
      `SELECT m.id, m.kind, m.text, m.plan_id, snippet(memories_fts, 0, '[', ']', '...', 10) AS snippet
       FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
       WHERE memories_fts MATCH ? AND m.workspace_id = ?
       ORDER BY bm25(memories_fts) LIMIT ?`,
    )
    .all(match, options.workspaceId, options.limit ?? 5) as {
    id: string;
    kind: string;
    text: string;
    plan_id: string | null;
    snippet: string;
  }[];
  return rows.map((row) => ({ id: row.id, kind: row.kind, text: row.text, planId: row.plan_id, snippet: row.snippet }));
}
