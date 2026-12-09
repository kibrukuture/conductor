import type { Database } from "bun:sqlite";

interface TruthEventRow {
  readonly id: string;
  readonly step_id: string | null;
  readonly run_id: string | null;
  readonly event: string;
  readonly commit_sha: string | null;
  readonly tree_sha: string | null;
  readonly evidence_hash: string | null;
  readonly payload_json: string | null;
  readonly prev_hash: string | null;
  readonly hash: string;
  readonly created_at: number;
  readonly updated_at: number;
}

import { parseJson, row as rowOf, rows as rowsOf, ulid } from "#src/shared/core.ts";

export interface TruthEventInput {
  readonly stepId: string | null;
  readonly runId: string | null;
  readonly event: string;
  readonly commitSha?: string | null;
  readonly treeSha?: string | null;
  readonly evidenceHash?: string | null;
  readonly payload: Record<string, unknown>;
  readonly now: number;
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/** Stable JSON so the same payload always hashes the same, key order included. */
export function canonicalJson(source: unknown): string {
  if (Array.isArray(source)) return `[${source.map(canonicalJson).join(",")}]`;
  if (source && typeof source === "object") {
    const entries = Object.entries(source).filter(([, inner]) => inner !== undefined);
    entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonicalJson(inner)}`).join(",")}}`;
  }
  return JSON.stringify(source);
}

/** The previous hash for this step, so every append extends one chain. */
export function truthHead(db: Database, stepId: string | null): string | null {
  if (stepId === null) {
    const headRow = rowOf<{ hash: string }>(
      db
        .query("SELECT hash FROM truth_events WHERE step_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1")
        .get(),
    );
    return headRow?.hash ?? null;
  }
  const headRow = rowOf<{ hash: string }>(
    db
      .query("SELECT hash FROM truth_events WHERE step_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(stepId),
  );
  return headRow?.hash ?? null;
}

/**
 * Appends one row whose hash covers the previous hash and the canonical
 * payload. Editing a row breaks every later row in the same step chain.
 */
export function appendTruthEvent(db: Database, input: TruthEventInput): TruthEventRow {
  const previousHash = truthHead(db, input.stepId);
  const payloadHash = sha256(canonicalJson({ event: input.event, ...input.payload }));
  const hash = sha256(`${previousHash ?? ""}${payloadHash}`);
  const id = ulid(input.now);
  db.query(
    `INSERT INTO truth_events (id, step_id, run_id, event, commit_sha, tree_sha, evidence_hash, payload_json, prev_hash, hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.stepId,
    input.runId,
    input.event,
    input.commitSha ?? null,
    input.treeSha ?? null,
    input.evidenceHash ?? null,
    JSON.stringify(input.payload),
    previousHash,
    hash,
    input.now,
    input.now,
  );
  const inserted = rowOf<TruthEventRow>(db.query("SELECT * FROM truth_events WHERE id = ?").get(id));
  if (!inserted) throw new Error(`truth event ${id} disappeared after insert`);
  return inserted;
}

export interface TruthChainIssue {
  readonly eventId: string;
  readonly detail: string;
}

/** Recomputes every hash; a mismatch means a row was edited or deleted. */
export function verifyTruthChain(db: Database, stepId: string | null): TruthChainIssue[] {
  const events =
    stepId === null
      ? rowsOf<TruthEventRow>(
          db.query("SELECT * FROM truth_events WHERE step_id IS NULL ORDER BY created_at, rowid").all(),
        )
      : rowsOf<TruthEventRow>(
          db.query("SELECT * FROM truth_events WHERE step_id = ? ORDER BY created_at, rowid").all(stepId),
        );
  const issues: TruthChainIssue[] = [];
  let previousHash: string | null = null;
  for (const event of events) {
    if ((event.prev_hash ?? null) !== previousHash) {
      issues.push({
        eventId: event.id,
        detail: `prev_hash is ${event.prev_hash ?? "null"}, expected ${previousHash ?? "null"}`,
      });
    }
    const payload = parseJson<Record<string, unknown>>(event.payload_json, {});
    const payloadHash = sha256(canonicalJson({ event: event.event, ...payload }));
    const expected = sha256(`${previousHash ?? ""}${payloadHash}`);
    if (event.hash !== expected) {
      issues.push({ eventId: event.id, detail: `hash is ${event.hash}, expected ${expected}` });
    }
    previousHash = event.hash;
  }
  return issues;
}
