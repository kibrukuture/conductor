import type { Database } from "bun:sqlite";
import { z } from "zod";
import { parseRecord, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

const truthHeadRowSchema = z.object({ hash: z.string() });
const truthEndRowSchema = z.object({ hash: z.string(), event_count: z.number() });
const truthChainRowSchema = z.object({ chain_id: z.string() });

const truthEventRowSchema = z.object({
  id: z.string(),
  step_id: z.string().nullable(),
  run_id: z.string().nullable(),
  event: z.string(),
  commit_sha: z.string().nullable(),
  tree_sha: z.string().nullable(),
  evidence_hash: z.string().nullable(),
  payload_json: z.string().nullable(),
  prev_hash: z.string().nullable(),
  hash: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
});

type TruthEventRow = z.infer<typeof truthEventRowSchema>;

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
    const headRow = checkedRow(
      truthHeadRowSchema,
      db
        .query("SELECT hash FROM truth_events WHERE step_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1")
        .get(),
    );
    return headRow?.hash ?? null;
  }
  const headRow = checkedRow(
    truthHeadRowSchema,
    db
      .query("SELECT hash FROM truth_events WHERE step_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(stepId),
  );
  return headRow?.hash ?? null;
}

/** Marks a hash that covers the whole row. Older rows were sealed without the mark, over their payload alone. */
const SEAL_PREFIX = "v2:";

type SealedFields = Omit<TruthEventRow, "hash" | "updated_at">;

/** Every field of the row and the hash before it. */
function sealOf(row: SealedFields): string {
  const { id, step_id, run_id, event, commit_sha, tree_sha, evidence_hash, payload_json, prev_hash, created_at } = row;
  const fields = { id, step_id, run_id, event, commit_sha, tree_sha, evidence_hash, prev_hash, created_at };
  return `${SEAL_PREFIX}${sha256(canonicalJson({ ...fields, payload: parseRecord(payload_json) }))}`;
}

/** What rows were sealed with before the whole row was. */
function payloadSealOf(row: Pick<TruthEventRow, "event" | "payload_json" | "prev_hash">): string {
  const payloadHash = sha256(canonicalJson({ event: row.event, ...parseRecord(row.payload_json) }));
  return sha256(`${row.prev_hash ?? ""}${payloadHash}`);
}

function chainId(stepId: string | null): string {
  return stepId ?? "workspace";
}

/**
 * Appends one row whose hash covers every field and the hash before it, and
 * moves the end of the chain to it. Editing or removing a row, the last one
 * included, no longer fits what the chain says.
 */
export function appendTruthEvent(db: Database, input: TruthEventInput): TruthEventRow {
  return tx(db, () => appendSealedEvent(db, input));
}

function appendSealedEvent(db: Database, input: TruthEventInput): TruthEventRow {
  const previousHash = truthHead(db, input.stepId);
  const id = ulid(input.now);
  const payloadText = JSON.stringify(input.payload);
  const hash = sealOf({
    id,
    step_id: input.stepId,
    run_id: input.runId,
    event: input.event,
    commit_sha: input.commitSha ?? null,
    tree_sha: input.treeSha ?? null,
    evidence_hash: input.evidenceHash ?? null,
    payload_json: payloadText,
    prev_hash: previousHash,
    created_at: input.now,
  });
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
    payloadText,
    previousHash,
    hash,
    input.now,
    input.now,
  );
  const inserted = checkedRow(truthEventRowSchema, db.query("SELECT * FROM truth_events WHERE id = ?").get(id));
  if (!inserted) throw new Error(`truth event ${id} disappeared after insert`);
  db.query(
    `INSERT INTO truth_heads (chain_id, hash, event_count, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT (chain_id) DO UPDATE SET hash = excluded.hash, event_count = event_count + 1, updated_at = excluded.updated_at`,
  ).run(chainId(input.stepId), hash, input.now);
  return inserted;
}

export interface TruthChainIssue {
  readonly eventId: string;
  readonly detail: string;
}

/** Recomputes every hash and compares the end; a mismatch means a row was edited, added or deleted. */
export function verifyTruthChain(db: Database, stepId: string | null): TruthChainIssue[] {
  const events =
    stepId === null
      ? checkedRows(
          truthEventRowSchema,
          db.query("SELECT * FROM truth_events WHERE step_id IS NULL ORDER BY created_at, rowid").all(),
        )
      : checkedRows(
          truthEventRowSchema,
          db.query("SELECT * FROM truth_events WHERE step_id = ? ORDER BY created_at, rowid").all(stepId),
        );
  const issues: TruthChainIssue[] = [];
  let previousHash: string | null = null;
  let hasFullSeal = false;
  for (const event of events) {
    if ((event.prev_hash ?? null) !== previousHash) {
      issues.push({
        eventId: event.id,
        detail: `prev_hash is ${event.prev_hash ?? "null"}, expected ${previousHash ?? "null"}`,
      });
    }
    // Once rows are sealed whole, a row with the old seal is a forgery.
    hasFullSeal ||= event.hash.startsWith(SEAL_PREFIX);
    const sealedRow: SealedFields = { ...event, prev_hash: previousHash };
    const expected = hasFullSeal ? sealOf(sealedRow) : payloadSealOf(sealedRow);
    if (event.hash !== expected) {
      issues.push({ eventId: event.id, detail: `hash is ${event.hash}, expected ${expected}` });
    }
    previousHash = event.hash;
  }
  const head = checkedRow(
    truthEndRowSchema,
    db.query("SELECT hash, event_count FROM truth_heads WHERE chain_id = ?").get(chainId(stepId)),
  );
  if (hasFullSeal && !head) issues.push({ eventId: "end", detail: "the record of where the chain ends is gone" });
  if (head && head.hash !== previousHash) {
    issues.push({
      eventId: "end",
      detail: `the chain ends at ${previousHash ?? "nothing"}, and ended at ${head.hash}: a row was removed or added`,
    });
  }
  return issues;
}

/** Every chain that has rows, or had them. */
export function verifyAllTruth(db: Database): TruthChainIssue[] {
  const chains = checkedRows(
    truthChainRowSchema,
    db
      .query(
        `SELECT DISTINCT COALESCE(step_id, 'workspace') AS chain_id FROM truth_events
         UNION SELECT chain_id FROM truth_heads`,
      )
      .all(),
  );
  return chains.flatMap(({ chain_id: id }) => verifyTruthChain(db, id === "workspace" ? null : id));
}
