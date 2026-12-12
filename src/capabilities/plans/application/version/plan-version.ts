import { asRecord, parseJson } from "#src/shared/core.ts";

/** The done step keys a plan version's diff carries forward. */
export function keptStepKeyList(diffJson: string | null): string[] {
  const parsed: unknown = parseJson<unknown>(diffJson, null);
  const parsedRecord = asRecord(parsed);
  if (!parsedRecord) return [];
  const stepKeyList = parsedRecord["kept"];
  if (!Array.isArray(stepKeyList)) return [];
  return stepKeyList.filter((key) => typeof key === "string");
}
