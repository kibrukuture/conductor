import { describe, expect, test } from "bun:test";
import { runConductorCheck } from "#src/capabilities/enforcement/index.ts";
import { runFinalGates } from "#src/capabilities/plans/index.ts";
import { isRecord, mustExist, parseJson, row as rowOf } from "#src/shared/core.ts";
import { CLEAN_SOURCE, commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";
import { makeCtx } from "#test/helpers.ts";

const STEP = { key: "s", title: "S", description: "plain", acceptance: [{ kind: "command", command: "true" }] };

/** A workspace repository whose `feature` branch holds `source`, with `master` checked out. */
function workspaceWithBranch(source: string): string {
  const root = fixtureRepo({ "src/settings.ts": CLEAN_SOURCE });
  git(root, ["switch", "-q", "-c", "feature"]);
  writeFiles(root, { "src/settings.ts": source });
  commitAll(root, "feature work");
  git(root, ["switch", "-q", "master"]);
  return root;
}

async function settledPlanOn(root: string, finalCheck: { kind: "command"; command: string }[]) {
  const ctx = makeCtx({ attach: true, root, checkTarget: runConductorCheck });
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "final gate",
    goal: "the Conductor check decides",
    finalCheck,
    steps: [STEP],
  });
  ctx.db.query("UPDATE plans SET status = 'active', branch = 'feature' WHERE id = ?").run(plan.id);
  ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
  await runFinalGates(ctx.conductor);
  const state = mustExist(
    rowOf<{ status: string; final_check_status: string; final_check_kind: string | null }>(
      ctx.db.query("SELECT status, final_check_status, final_check_kind FROM plans WHERE id = ?").get(plan.id),
    ),
    "plan",
  );
  const audits = ctx.db
    .query("SELECT action, after_json FROM audit_log WHERE entity_id = ? AND action LIKE 'plan.final_check_%'")
    .all(plan.id);
  return { state, audits };
}

function checkOf(audit: unknown): Record<string, unknown> {
  if (!isRecord(audit) || typeof audit["after_json"] !== "string") return {};
  const after = parseJson<unknown>(audit["after_json"], {});
  const check = isRecord(after) ? after["check"] : undefined;
  return isRecord(check) ? check : {};
}

describe("the final gate runs the Conductor check", () => {
  test("an `as` cast on the plan branch blocks the plan even when the extra criteria are `true`", async () => {
    const root = workspaceWithBranch("export const port = JSON.parse('3') as number;\n");
    const { state, audits } = await settledPlanOn(root, [{ kind: "command", command: "true" }]);
    expect(state).toEqual({ status: "blocked", final_check_status: "failed", final_check_kind: "deterministic" });
    expect(audits).toHaveLength(1);
    const check = checkOf(audits[0]);
    expect(check["state"]).toBe("noncompliant");
    expect(check["treeHash"]).toBe(git(root, ["rev-parse", "feature^{tree}"]));
    expect(JSON.stringify(check["diagnostics"])).toContain("CTS-AS");
  });

  test("clean code on the plan branch passes and records the verdict", async () => {
    const root = workspaceWithBranch(`${CLEAN_SOURCE}export const extra = 1;\n`);
    const { state, audits } = await settledPlanOn(root, []);
    expect(state.final_check_status).toBe("passed");
    expect(
      checkOf(audits.find((audit) => isRecord(audit) && audit["action"] === "plan.final_check_passed")),
    ).toMatchObject({ state: "compliant" });
  });

  test("the plan branch is judged, not the clean master folder", async () => {
    const root = workspaceWithBranch("export const port = JSON.parse('3') as number;\n");
    expect(runConductorCheck(root).state).toBe("compliant");
    const { state } = await settledPlanOn(root, []);
    expect(state.final_check_status).toBe("failed");
  });

  test("a checker error retries once, then blocks", async () => {
    const root = workspaceWithBranch(`${CLEAN_SOURCE}export const other = 2;\n`);
    const ctx = makeCtx({ attach: true, root, checkTarget: runConductorCheck });
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "t", goal: "g", steps: [STEP] });
    ctx.db.query("UPDATE plans SET status = 'active', branch = 'no-such-branch' WHERE id = ?").run(plan.id);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
    const status = () =>
      rowOf<{ status: string; final_check_status: string }>(
        ctx.db.query("SELECT status, final_check_status FROM plans WHERE id = ?").get(plan.id),
      );
    await runFinalGates(ctx.conductor);
    expect(status()).toEqual({ status: "active", final_check_status: "pending" });
    ctx.db.query("UPDATE plans SET final_check_next_retry_at = NULL WHERE id = ?").run(plan.id);
    await runFinalGates(ctx.conductor);
    expect(status()).toEqual({ status: "blocked", final_check_status: "failed" });
  });
});
