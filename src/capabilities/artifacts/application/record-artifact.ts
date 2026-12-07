import type { Database } from "bun:sqlite";
import { insertArtifact, selectArtifacts } from "#src/capabilities/artifacts/application/artifact-store.ts";
import type { ArtifactInput, ArtifactRow } from "#src/capabilities/artifacts/domain/artifact.ts";

/** Stores one artifact row. The file itself lives on disk. */
export function recordArtifact(db: Database, input: ArtifactInput): ArtifactRow {
  return insertArtifact(db, input);
}

/** Lists artifacts, newest last, optionally for one run. */
export function listArtifacts(db: Database, runId?: string): ArtifactRow[] {
  return selectArtifacts(db, runId);
}
