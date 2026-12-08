/** One stored artifact: a file on disk plus its content digest. */
export interface ArtifactRow {
  id: string;
  run_id: string | null;
  kind: string;
  path: string;
  bytes: number;
  sha256: string;
  created_at: number;
  updated_at: number;
}

export interface ArtifactInput {
  runId?: string | null;
  kind: string;
  path: string;
  bytes: number;
  sha256: string;
  now: number;
}

/** The part of an artifact acceptance criterion this capability needs. */
export interface ArtifactCheck {
  path: string;
  minBytes?: number | undefined;
  mustChange?: boolean | undefined;
  /** A committed image the artifact is compared against. */
  baseline?: string | undefined;
}

export interface ArtifactCheckResult {
  kind: "artifact";
  hasPassed: boolean;
  detail: string;
  output?: string | undefined;
}
