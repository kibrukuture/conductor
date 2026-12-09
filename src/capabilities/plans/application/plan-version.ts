import { isRecord, parseJson } from "#src/shared/core.ts";

/** The done step keys a plan version's diff carries forward. */
export function keptStepKeyList(diffJson: string | null): string[] {
  const parsed: unknown = parseJson<unknown>(diffJson, null);
  if (!isRecord(parsed)) return [];
  const stepKeyList = parsed["kept"];
  if (!Array.isArray(stepKeyList)) return [];
  return stepKeyList.filter((key): key is string => typeof key === "string");
}
