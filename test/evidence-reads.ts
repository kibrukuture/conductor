import { readFileSync } from "node:fs";
import { type EvidenceManifest, evidenceManifestSchema } from "#src/capabilities/truth/domain/evidence.ts";
import { ConductorError } from "#src/shared/core.ts";

/** Reads back what a run recorded as its proof. */
export function readEvidenceManifest(path: string): EvidenceManifest {
  const parsed = evidenceManifestSchema.safeParse(JSON.parse(readFileSync(path).toString("utf8")));
  if (!parsed.success) throw new ConductorError("invalid_input", `not an evidence manifest: ${path}`);
  return parsed.data;
}
