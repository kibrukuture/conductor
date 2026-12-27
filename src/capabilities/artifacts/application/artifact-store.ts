import type { Database } from "bun:sqlite";
import { z } from "zod";
import { checkedRow } from "#src/shared/schema.ts";

const selectLatestArtifactDigestRowSchema = z.object({ sha256: z.string() });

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
