import { parseTrailers } from "#src/capabilities/truth/index.ts";

const REQUIRED_TRAILERS = [
  "Conductor-Plan",
  "Conductor-Step",
  "Conductor-Attempt",
  "Conductor-Evidence",
  "Change-Id",
] as const;
const CHANGE_ID = /^I[0-9a-f]{40}$/;

export function validateCommit(message: string, expectedPlanId?: string): string[] {
  const trailers = parseTrailers(message);
  const issues: string[] = [];
  for (const key of REQUIRED_TRAILERS) {
    if (!trailers[key]) issues.push(`missing trailer ${key}`);
  }
  const id = trailers["Change-Id"];
  if (id && !CHANGE_ID.test(id)) issues.push(`malformed Change-Id: ${id}`);
  const attempt = trailers["Conductor-Attempt"];
  if (attempt && !/^\d+$/.test(attempt)) issues.push(`attempt is not a number: ${attempt}`);
  const evidence = trailers["Conductor-Evidence"];
  if (evidence && !evidence.startsWith("sha256:")) issues.push("evidence trailer is not sha256:...");
  if (expectedPlanId && trailers["Conductor-Plan"] !== expectedPlanId) {
    issues.push(`plan trailer is ${trailers["Conductor-Plan"] ?? "missing"}, expected ${expectedPlanId}`);
  }
  return issues;
}
