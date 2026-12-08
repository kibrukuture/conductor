import { jsonRecord } from "#test/helpers.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlanSteps, listPlans, type StepInput } from "#src/capabilities/plans/index.ts";
import { Conductor, kindRole } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

function harness() {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-kinds-"));
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: {
      ...DEFAULT_CONFIG,
      models: {
        roles: { plan: ["frontier-a", "frontier-b"], execute: ["fast", "slow"], review: ["reviewer"] },
        cooldownMs: 300_000,
        prices: {},
      },
    },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "k", rootPath: root }),
    "conductor.registerWorkspace({ name:  k , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, conductor, session };
}

async function expand(delegate: NonNullable<StepInput["delegate"]>) {
  const ctx = harness();
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.session.id,
    title: "parent",
    goal: "g",
    steps: [{ key: "parent", title: "expand", description: "d", acceptance: [], delegate }],
  });
  const submitted = ctx.conductor.submitPlan(plan.id);
  await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
  await ctx.conductor.tick();
  const child = mustExist(
    listPlans(ctx.db).find((p) => p.parent_plan_id === plan.id),
    "listPlans(ctx.db).find((p) => p.parent_plan_id ===",
  );
  return { ctx, child, steps: getPlanSteps(ctx.db, child.id) };
}

const childSteps: StepInput[] = [
  { key: "c1", title: "child work", description: "d", acceptance: [] },
  { key: "c2", title: "pinned", description: "d", acceptance: [], model: "explicit" },
];

describe("delegation kinds and tiers", () => {
  test("kind maps to a role", () => {
    expect(kindRole("explore")).toBe("plan");
    expect(kindRole("review")).toBe("review");
    expect(kindRole("implement")).toBe("execute");
    expect(kindRole("test")).toBe("execute");
  });

  test("explore uses the plan catalog, first entry by default", async () => {
    const { steps } = await expand({ title: "child", goal: "g", steps: childSteps, kind: "explore" });
    expect(
      mustExist(
        steps.find((s) => s.key === "c1"),
        "steps.find((s) => s.key ===  c1 )",
      ).model,
    ).toBe("frontier-a");
    expect(
      mustExist(
        steps.find((s) => s.key === "c2"),
        "steps.find((s) => s.key ===  c2 )",
      ).model,
    ).toBe("explicit");
  });

  test("the small tier takes the last catalog entry", async () => {
    const { steps } = await expand({ title: "child", goal: "g", steps: childSteps, kind: "explore", tier: "small" });
    expect(
      mustExist(
        steps.find((s) => s.key === "c1"),
        "steps.find((s) => s.key ===  c1 )",
      ).model,
    ).toBe("frontier-b");
  });

  test("review uses the review catalog", async () => {
    const { steps } = await expand({ title: "child", goal: "g", steps: childSteps, kind: "review" });
    expect(
      mustExist(
        steps.find((s) => s.key === "c1"),
        "steps.find((s) => s.key ===  c1 )",
      ).model,
    ).toBe("reviewer");
  });

  test("implement uses the execute catalog", async () => {
    const { steps } = await expand({ title: "child", goal: "g", steps: childSteps, kind: "implement" });
    expect(
      mustExist(
        steps.find((s) => s.key === "c1"),
        "steps.find((s) => s.key ===  c1 )",
      ).model,
    ).toBe("fast");
  });

  test("no kind means no model override", async () => {
    const { ctx, child, steps } = await expand({ title: "child", goal: "g", steps: childSteps });
    expect(
      mustExist(
        steps.find((s) => s.key === "c1"),
        "steps.find((s) => s.key ===  c1 )",
      ).model,
    ).toBeNull();
    const audit = mustExistRow(
      rowOf<{
        after_json: string;
      }>(ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'step.delegated'").get()),
      "row",
    );
    expect(jsonRecord(audit.after_json)["kind"]).toBeNull();
    expect(child.id).toBeTruthy();
  });

  test("a kind with an empty catalog falls back to no override", async () => {
    const ctx = harness();
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "parent",
      goal: "g",
      steps: [
        {
          key: "parent",
          title: "expand",
          description: "d",
          acceptance: [],
          delegate: { title: "c", goal: "g", steps: childSteps, kind: "review" },
        },
      ],
    });
    // Empty the review catalog after plan creation.
    ctx.conductor.config.models.roles.review = [];
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await ctx.conductor.tick();
    const child = mustExist(
      listPlans(ctx.db).find((p) => p.parent_plan_id === plan.id),
      "listPlans(ctx.db).find((p) => p.parent_plan_id ===",
    );
    expect(
      mustExist(
        getPlanSteps(ctx.db, child.id).find((s) => s.key === "c1"),
        "getPlanSteps(ctx.db, child.id).find((s) => s.key =",
      ).model,
    ).toBeNull();
  });
});
