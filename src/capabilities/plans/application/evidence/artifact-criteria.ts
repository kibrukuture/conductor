import { z } from "zod";
import { unknownList } from "#src/shared/core.ts";

const artifactSchema = z.object({
  kind: z.literal("artifact"),
  path: z.string(),
  mediaType: z.string().optional(),
  minBytes: z.number().optional(),
  mustChange: z.boolean().optional(),
});

export type ArtifactCriterion = z.infer<typeof artifactSchema>;

/** The well-formed artifact criteria of a step's acceptance list. */
export function artifactCriteria(acceptance: unknown): ArtifactCriterion[] {
  return unknownList(acceptance).flatMap((entry) => {
    const parsed = artifactSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}
