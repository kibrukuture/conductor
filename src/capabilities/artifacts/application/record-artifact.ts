import type { Database } from "bun:sqlite";
import type { ArtifactInput, ArtifactRow } from "../domain/artifact";
import { insertArtifact, selectArtifacts } from "./artifact-store";

/** Stores one artifact row. The file itself lives on disk. */
export function recordArtifact(db: Database, input: ArtifactInput): ArtifactRow {
  return insertArtifact(db, input);
}

/** Lists artifacts, newest last, optionally for one run. */
export function listArtifacts(db: Database, runId?: string): ArtifactRow[] {
  return selectArtifacts(db, runId);
}
