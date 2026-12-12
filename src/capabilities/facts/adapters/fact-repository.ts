import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { Fact, FactScope } from "#src/capabilities/facts/domain/fact.ts";
import { ConductorError, oneOf, parseJson, row as rowOf, rows as rowsOf, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

export const FACT_SCOPE_LIST = ["node", "cohort", "tree", "global"] as const;

/** A more specific scope sees the broader ones: node sees cohort, tree and global. */
const SCOPE_RANK: Readonly<Record<FactScope, number>> = { global: 0, tree: 1, cohort: 2, node: 3 };

export interface PublishFactInput {
  readonly author: string;
  readonly scope: FactScope;
  readonly subject: string;
  readonly claim: string;
  readonly evidence?: readonly unknown[] | undefined;
  readonly confidence?: number | undefined;
  readonly version?: number | undefined;
  readonly supersedes?: string | null | undefined;
  readonly now: number;
}

export interface FactQuery {
  readonly scope?: FactScope | undefined;
  readonly subject?: string | undefined;
}

export interface LatestFactInput {
  readonly author: string;
  readonly subject: string;
}

const factRowSchema = z.object({
  id: z.string(),
  author: z.string(),
  scope: z.string(),
  subject: z.string(),
  claim: z.string(),
  evidence_json: z.string(),
  confidence: z.number(),
  version: z.number(),
  supersedes: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

type FactRow = z.infer<typeof factRowSchema>;

function toFact(factRow: FactRow): Fact {
  const scope = oneOf(factRow.scope, FACT_SCOPE_LIST);
  if (!scope) {
    throw new ConductorError("internal", `unknown fact scope ${factRow.scope}`);
  }
  return {
    id: factRow.id,
    author: factRow.author,
    scope,
    subject: factRow.subject,
    claim: factRow.claim,
    evidence: parseJson<unknown[]>(factRow.evidence_json, []),
    confidence: factRow.confidence,
    version: factRow.version,
    supersedes: factRow.supersedes,
    createdAt: factRow.created_at,
    updatedAt: factRow.updated_at,
  };
}

function validate(input: PublishFactInput): void {
  if (!oneOf(input.scope, FACT_SCOPE_LIST))
    throw new ConductorError("invalid_input", "a fact scope is node, cohort, tree or global");
  if (!input.author.trim()) throw new ConductorError("invalid_input", "a fact needs an author");
  if (!input.subject.trim()) throw new ConductorError("invalid_input", "a fact needs a subject");
  if (!input.claim.trim()) throw new ConductorError("invalid_input", "a fact needs a claim");
  if (input.version !== undefined && (!Number.isInteger(input.version) || input.version < 1)) {
    throw new ConductorError("invalid_input", "a fact version must be a positive integer");
  }
  if (input.confidence !== undefined && (input.confidence < 0 || input.confidence > 1)) {
    throw new ConductorError("invalid_input", "a fact confidence must be between 0 and 1");
  }
}

function findVersion(db: Database, author: string, subject: string, version: number): Fact | null {
  const factRow = checkedRow(
    factRowSchema,
    db.query("SELECT * FROM facts WHERE author = ? AND subject = ? AND version = ?").get(author, subject, version),
  );
  return factRow === null ? null : toFact(factRow);
}

/** The latest version for one author and subject, or null. */
export function latestFact(db: Database, input: LatestFactInput): Fact | null {
  const factRow = checkedRow(
    factRowSchema,
    db
      .query("SELECT * FROM facts WHERE author = ? AND subject = ? ORDER BY version DESC, id DESC LIMIT 1")
      .get(input.author, input.subject),
  );
  return factRow === null ? null : toFact(factRow);
}

/**
 * Appends one fact. The next version for the author and subject is chosen when
 * the caller does not pass one, and the previous version is superseded. There
 * is no update path.
 */
export function publishFact(db: Database, input: PublishFactInput): Fact {
  validate(input);
  return tx(db, () => {
    const previous = latestFact(db, { author: input.author, subject: input.subject });
    const version = input.version ?? (previous?.version ?? 0) + 1;
    // A replay of the same author, subject and version is a no-op.
    const existingFact = findVersion(db, input.author, input.subject, version);
    if (existingFact) return existingFact;
    if (previous && version <= previous.version) {
      throw new ConductorError("conflict", `version ${version} must exceed ${previous.version}`);
    }
    const factId = ulid(input.now);
    db.query(
      `INSERT INTO facts (id, author, scope, subject, claim, evidence_json, confidence, version, supersedes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      factId,
      input.author,
      input.scope,
      input.subject,
      input.claim,
      JSON.stringify(input.evidence ?? []),
      input.confidence ?? 1,
      version,
      input.supersedes ?? previous?.id ?? null,
      input.now,
      input.now,
    );
    return mustFact(db, factId);
  });
}

/** Every matching version visible at the query scope, newest first. */
export function listFacts(db: Database, query: FactQuery = {}): Fact[] {
  const subject = query.subject ?? null;
  const maxRank = query.scope ? SCOPE_RANK[query.scope] : SCOPE_RANK.node;
  return checkedRows(
    factRowSchema,
    db
      .query(
        `SELECT * FROM facts
         WHERE (? IS NULL OR (CASE scope
             WHEN 'global' THEN 0 WHEN 'tree' THEN 1 WHEN 'cohort' THEN 2 WHEN 'node' THEN 3
           END) <= ?)
           AND (? IS NULL OR subject = ?)
         ORDER BY subject ASC, version DESC, created_at DESC, id ASC`,
      )
      .all(query.scope ?? null, maxRank, subject, subject),
  ).map(toFact);
}

function mustFact(db: Database, factId: string): Fact {
  const factRow = checkedRow(factRowSchema, db.query("SELECT * FROM facts WHERE id = ?").get(factId));
  if (!factRow) throw new ConductorError("not_found", `fact ${factId}`);
  return toFact(factRow);
}
