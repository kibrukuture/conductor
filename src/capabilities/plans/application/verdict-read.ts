import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { getWorkspace } from "#src/engine/domain.ts";
import { getPlan, getSession, getStep } from "#src/engine/store.ts";
import { parseJson } from "#src/shared/core.ts";
import { resolveInside } from "#src/shared/fs.ts";

export const VERDICT_DIR = ".conductor/verdicts";

export function readVerdictReasons(host: { readonly db: Database }, stepId: string): string {
  const step = getStep(host.db, stepId);
  const plan = step ? getPlan(host.db, step.plan_id) : null;
  const session = plan ? getSession(host.db, plan.session_id) : null;
  const workspace = session ? getWorkspace(host.db, session.workspace_id) : null;
  if (!workspace) return "the independent review failed";
  try {
    const path = resolveInside(workspace.root_path, `${VERDICT_DIR}/${stepId}.json`);
    const verdict = parseJson<{ reasons?: string[] }>(readFileSync(path, "utf8"), {});
    return (verdict.reasons ?? []).join("; ").slice(0, 1000) || "the independent review returned no reasons";
  } catch {
    return "the independent review failed without a readable verdict";
  }
}
