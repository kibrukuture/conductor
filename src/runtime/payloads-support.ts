import { z } from "zod";
import { ConductorError } from "#src/shared/core.ts";
import { decode } from "#src/shared/schema.ts";

/** Arbitrary JSON, expressed without z.any() or z.unknown(). */
export const jsonShape: z.ZodType<unknown> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(jsonShape), z.record(z.string(), jsonShape)]),
);

export type JsonShape = z.infer<typeof jsonShape>;

export function requirePayload<T>(label: string, schema: z.ZodType<T>, input: unknown): T {
  const parsed = decode(schema, input);
  if (parsed.ok) return parsed.value;
  const issue = parsed.issues[0];
  const columnName = issue && issue.path.length > 0 ? issue.path.join(".") : "(payload)";
  throw new ConductorError("invalid_input", `${label}.${columnName}: ${issue?.message ?? "invalid payload"}`);
}
