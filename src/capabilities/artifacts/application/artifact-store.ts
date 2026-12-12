import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { ArtifactInput, ArtifactRow } from "#src/capabilities/artifacts/domain/artifact.ts";
import { decodeArtifactRow, decodeArtifactRows } from "#src/engine/row-decoders.ts";
import { row as rowOf, ulid } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";

const selectLatestArtifactDigestRowSchema = z.object({ sha256: z.string() });

export function insertArtifact(db: Database, input: ArtifactInput): ArtifactRow {
  const id = ulid();
  db.query(
    `INSERT INTO artifacts (id, run_id, kind, path, bytes, sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.runId ?? null, input.kind, input.path, input.bytes, input.sha256, input.now, input.now);
  return decodeArtifactRow(db.query("SELECT * FROM artifacts WHERE id = ?").get(id));
}

export function selectArtifacts(db: Database, runId?: string): ArtifactRow[] {
  if (runId)
    return decodeArtifactRows(db.query("SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at").all(runId));
  return decodeArtifactRows(db.query("SELECT * FROM artifacts ORDER BY created_at").all());
}

/** The digest of the most recent artifact stored at either path. */
export function selectLatestArtifactDigest(db: Database, absolutePath: string, relativePath: string): string | null {
  const row = checkedRow(
    selectLatestArtifactDigestRowSchema,
    db
      .query("SELECT sha256 FROM artifacts WHERE path IN (?, ?) ORDER BY created_at DESC LIMIT 1")
      .get(absolutePath, relativePath),
  );
  return row?.sha256 ?? null;
}
