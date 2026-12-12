import type { z } from "zod";
import { ConductorError } from "#src/shared/core.ts";
import { decode } from "#src/shared/schema.ts";

export { type JsonShape, jsonShape } from "#src/shared/schema.ts";

export function requirePayload<T>(label: string, schema: z.ZodType<T>, input: unknown): T {
  const parsed = decode(schema, input);
  if (parsed.ok) return parsed.value;
  const issue = parsed.issues[0];
  const columnName = issue && issue.path.length > 0 ? issue.path.join(".") : "(payload)";
  throw new ConductorError("invalid_input", `${label}.${columnName}: ${issue?.message ?? "invalid payload"}`);
}
