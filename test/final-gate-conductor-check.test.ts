import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { type ProjectTestRun, runConductorCheck, runProjectTests } from "#src/capabilities/enforcement/index.ts";
import { runFinalGates } from "#src/capabilities/plans/index.ts";
import { asRecord, mustExist, parseJson } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";
import { CLEAN_SOURCE, commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";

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

async function settledPlanOn(
  root: string,
  finalCheck: { kind: "command"; command: string }[],
  testTarget: ProjectTestRun = () => Promise.resolve(null),
) {
  const ctx = makeCtx({ attach: true, root, checkTarget: runConductorCheck, testTarget });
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
    checkedRow(
      z.object({ status: z.string(), final_check_status: z.string(), final_check_kind: z.string().nullable() }),
      ctx.db.query("SELECT status, final_check_status, final_check_kind FROM plans WHERE id = ?").get(plan.id),
    ),
    "plan",
  );
  const audits = ctx.db
    .query("SELECT action, after_json FROM audit_log WHERE entity_id = ? AND action LIKE 'plan.final_check_%'")
    .all(plan.id);
  const repair = checkedRow(
    z.object({ key: z.string(), status: z.string(), description: z.string() }),
    ctx.db
      .query("SELECT key, status, description FROM steps WHERE plan_id = ? AND key LIKE 'final-repair-%'")
      .get(plan.id),
  );
  return { state, audits, repair };
}

function checkOf(audit: unknown): Record<string, unknown> {
  const auditRecord = asRecord(audit);
  if (!auditRecord || typeof auditRecord["after_json"] !== "string") return {};
  const after = parseJson(auditRecord["after_json"]);
  const check = asRecord(after)?.["check"];
  return asRecord(check) ?? {};
}

describe("the final gate runs the Conductor check", () => {
  test("an `as` cast on the plan branch goes back to the agent even when the extra criteria are `true`", async () => {
    const root = workspaceWithBranch("export const port = JSON.parse('3') as number;\n");
    const { state, audits, repair } = await settledPlanOn(root, [{ kind: "command", command: "true" }]);
    // Never done, never waiting for a person: the plan stays active and the
    // agent gets a repair step naming the exact rule.
    expect(state).toEqual({ status: "active", final_check_status: "pending", final_check_kind: "deterministic" });
    expect(repair?.key).toBe("final-repair-1");
    expect(repair?.status).toBe("ready");
    expect(repair?.description).toContain("CTS-AS");
    expect(audits).toHaveLength(1);
    expect(asRecord(audits[0])?.["action"]).toBe("plan.final_check_repair_requested");
    const check = checkOf(audits[0]);
    expect(check["state"]).toBe("noncompliant");
    expect(check["treeHash"]).toBe(git(root, ["rev-parse", "feature^{tree}"]));
    expect(JSON.stringify(check["diagnostics"])).toContain("CTS-AS");
  });

  test("clean code on the plan branch passes and records the verdict", async () => {
    const root = workspaceWithBranch(`${CLEAN_SOURCE}export const extra = 1;\n`);
    const { state, audits } = await settledPlanOn(root, []);
    expect(state.final_check_status).toBe("passed");
    expect(checkOf(audits.find((audit) => asRecord(audit)?.["action"] === "plan.final_check_passed"))).toMatchObject({
      state: "compliant",
    });
  });

  test("clean code without one test that ran is not finished: the agent is sent to write them", async () => {
    const root = workspaceWithBranch(`${CLEAN_SOURCE}export const extra = 1;\n`);
    const { state, repair } = await settledPlanOn(root, [{ kind: "command", command: "true" }], runProjectTests);
    expect(state).toEqual({ status: "active", final_check_status: "pending", final_check_kind: "deterministic" });
    expect(repair?.description).toContain("CTS-NO-TESTS");
  });

  test("the plan branch is judged, not the clean master folder", async () => {
    const root = workspaceWithBranch("export const port = JSON.parse('3') as number;\n");
    expect(runConductorCheck(root).state).toBe("compliant");
    const { state, repair } = await settledPlanOn(root, []);
    expect(state.final_check_kind).toBe("deterministic");
    expect(repair?.description).toContain("CTS-AS");
  });

  test("a checker error retries once, then goes back as a repair step", async () => {
    const root = workspaceWithBranch(`${CLEAN_SOURCE}export const other = 2;\n`);
    const ctx = makeCtx({ attach: true, root, checkTarget: runConductorCheck });
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "t", goal: "g", steps: [STEP] });
    ctx.db.query("UPDATE plans SET status = 'active', branch = 'no-such-branch' WHERE id = ?").run(plan.id);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
    const status = () =>
      checkedRow(
        z.object({ status: z.string(), final_check_status: z.string() }),
        ctx.db.query("SELECT status, final_check_status FROM plans WHERE id = ?").get(plan.id),
      );
    await runFinalGates(ctx.conductor);
    expect(status()).toEqual({ status: "active", final_check_status: "pending" });
    ctx.db.query("UPDATE plans SET final_check_next_retry_at = NULL WHERE id = ?").run(plan.id);
    await runFinalGates(ctx.conductor);
    expect(status()).toEqual({ status: "active", final_check_status: "pending" });
    expect(
      ctx.db.query("SELECT COUNT(*) AS n FROM steps WHERE plan_id = ? AND key = 'final-repair-1'").get(plan.id),
    ).toEqual({ n: 1 });
  });
});
