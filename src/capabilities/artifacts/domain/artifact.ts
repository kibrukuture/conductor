import { z } from "zod";

/** One stored artifact: a file on disk plus its content digest. */
export const artifactRowSchema = z.object({
  id: z.string(),
  run_id: z.string().nullable(),
  kind: z.string(),
  path: z.string(),
  bytes: z.number().int(),
  sha256: z.string(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
});
export type ArtifactRow = z.infer<typeof artifactRowSchema>;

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
