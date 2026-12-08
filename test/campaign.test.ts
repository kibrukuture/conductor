import { describe, expect, test } from "bun:test";
import { getCampaign } from "#src/capabilities/campaigns/index.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { Conductor, parseCompletion } from "#src/engine/service.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, mustExist as mustExistRow, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

const PROPOSAL = {
  title: "batch one",
  goal: "start the compiler",
  steps: [
    {
      key: "lexer",
      title: "write the lexer",
      description: "tokens",
      acceptance: [{ kind: "command", command: "true" }],
    },
  ],
};
const fenced = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

function setup(ctx: TestCtx, options: { maxPlans?: number; durationMs?: number } = {}) {
  const conductor = new Conductor({
    db: ctx.db,
    clock: ctx.clock,
    runtime: ctx.runtime,
    ownerId: "daemon-a",
    workspaceRoot: ctx.root,
    config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true } },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "camp", rootPath: ctx.root }),
    "conductor.registerWorkspace({ name:  camp , rootPa",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const campaign = conductor.startCampaign({
    workspaceId: workspace.id,
    sessionId: session.id,
    goal: "build a tiny compiler",
    maxPlans: options.maxPlans ?? 5,
    durationMs: options.durationMs,
  });
  return { conductor, session, campaign, workspace };
}

describe("campaigns", () => {
  test("a campaign plans, executes and plans the next batch", async () => {
    const ctx = makeCtx({ attach: true });
    const { conductor, campaign } = setup(ctx);
    ctx.runtime.scriptSession("rt-1", [
      { outcome: "ok", payload: { summary: fenced(PROPOSAL) } },
      { outcome: "ok", payload: { summary: fenced({ ...PROPOSAL, title: "batch two" }) } },
    ]);

    await conductor.tick(); // proposes batch one
    const request = mustExistRow(
      rowOf<{
        status: string;
      }>(ctx.db.query("SELECT * FROM planning_requests WHERE campaign_id = ?").get(campaign.id)),
      "row",
    );
    expect(request.status).toBe("pending");

    await conductor.tick(); // settles the draft and activates it
    const afterFirst = mustExist(getCampaign(ctx.db, campaign.id), "getCampaign(ctx.db, campaign.id)");
    expect(afterFirst.plan_count).toBe(1);
    const plan = mustExist(
      getPlan(ctx.db, mustExist(afterFirst.last_plan_id, "afterFirst.last_plan_id")),
      "getPlan(ctx.db, afterFirst.last_plan_id!)",
    );
    expect(plan.status).toBe("active");

    for (let i = 0; i < 8 && mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status !== "done"; i++)
      await conductor.tick();
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");

    await conductor.tick(); // plans batch two
    expect(
      mustExistRow(
        rowOf<{
          n: number;
        }>(ctx.db.query("SELECT COUNT(*) AS n FROM planning_requests WHERE campaign_id = ?").get(campaign.id)),
        "row",
      ).n,
    ).toBe(2);
  });

  test("a completion reply ends the campaign and creates no plan", async () => {
    const ctx = makeCtx({ attach: true });
    const { conductor, campaign } = setup(ctx);
    ctx.runtime.scriptSession("rt-1", [
      { outcome: "ok", payload: { summary: fenced({ complete: true, reason: "all done" }) } },
    ]);
    await conductor.tick();
    await conductor.tick();
    const settled = mustExist(getCampaign(ctx.db, campaign.id), "getCampaign(ctx.db, campaign.id)");
    expect(settled.status).toBe("done");
    expect(settled.stop_reason).toBe("all done");
    expect(ctx.db.query("SELECT COUNT(*) AS n FROM plans").get()).toEqual({ n: 0 });
  });

  test("the plan budget ends the campaign", async () => {
    const ctx = makeCtx({ attach: true });
    const { conductor, campaign } = setup(ctx, { maxPlans: 1 });
    ctx.runtime.scriptSession("rt-1", [{ outcome: "ok", payload: { summary: fenced(PROPOSAL) } }]);
    await conductor.tick();
    await conductor.tick();
    const plan = mustExist(
      getPlan(
        ctx.db,
        mustExist(
          mustExist(getCampaign(ctx.db, campaign.id), "getCampaign(ctx.db, campaign.id)").last_plan_id,
          "getCampaign(ctx.db, campaign.id)!.last_plan_id",
        ),
      ),
      "getPlan(ctx.db, getCampaign(ctx.db, campaign.id)!.",
    );
    for (let i = 0; i < 8 && mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status !== "done"; i++)
      await conductor.tick();
    await conductor.tick();
    expect(mustExist(getCampaign(ctx.db, campaign.id), "getCampaign(ctx.db, campaign.id)").status).toBe("exhausted");
  });

  test("the deadline ends the campaign", async () => {
    const ctx = makeCtx({ attach: true });
    const { conductor, campaign } = setup(ctx, { durationMs: 1000 });
    ctx.clock.advance(2000);
    await conductor.tick();
    expect(mustExist(getCampaign(ctx.db, campaign.id), "getCampaign(ctx.db, campaign.id)").status).toBe("exhausted");
    expect(mustExist(getCampaign(ctx.db, campaign.id), "getCampaign(ctx.db, campaign.id)").stop_reason).toContain(
      "deadline",
    );
  });

  test("a busy chat is not planned into", async () => {
    const ctx = makeCtx({ attach: true });
    const { conductor, campaign } = setup(ctx);
    ctx.runtime.setSessionStatus("rt-1", "busy");
    await conductor.tick();
    const requests = mustExistRow(
      rowOf<{
        n: number;
      }>(ctx.db.query("SELECT COUNT(*) AS n FROM planning_requests WHERE campaign_id = ?").get(campaign.id)),
      "row",
    );
    expect(requests.n).toBe(0);
    ctx.runtime.setSessionStatus("rt-1", "idle");
    await conductor.tick();
    expect(
      mustExistRow(
        rowOf<{
          n: number;
        }>(ctx.db.query("SELECT COUNT(*) AS n FROM planning_requests WHERE campaign_id = ?").get(campaign.id)),
        "row",
      ).n,
    ).toBe(1);
  });

  test("a retry carries the previous validation error into the planning prompt", async () => {
    const ctx = makeCtx({ attach: true });
    const { conductor, campaign } = setup(ctx);
    ctx.runtime.scriptSession("rt-1", [{ outcome: "ok", payload: { summary: "no plan here" } }]);
    await conductor.tick(); // creates the first request
    await conductor.tick(); // fails it, then immediately plans again
    const requests = rowsOf<{ goal: string }>(
      ctx.db.query("SELECT goal FROM planning_requests WHERE campaign_id = ? ORDER BY rowid").all(campaign.id),
    );
    expect(requests.length).toBe(2);
    expect(mustExist(requests[1], "requests[1]").goal).toContain("previous proposal was rejected");
    expect(mustExist(requests[1], "requests[1]").goal).toContain("no fenced json");
  });

  test("a malformed planning reply does not create a plan and the campaign waits", async () => {
    const ctx = makeCtx({ attach: true });
    const { conductor, campaign } = setup(ctx);
    ctx.runtime.scriptSession("rt-1", [{ outcome: "ok", payload: { summary: "no plan here" } }]);
    await conductor.tick();
    await conductor.tick();
    expect(mustExist(getCampaign(ctx.db, campaign.id), "getCampaign(ctx.db, campaign.id)").plan_count).toBe(0);
    expect(ctx.db.query("SELECT COUNT(*) AS n FROM plans").get()).toEqual({ n: 0 });
  });

  test("a blocked step is carried into the next planning prompt", async () => {
    const ctx = makeCtx({ attach: true });
    const { conductor, campaign } = setup(ctx);
    ctx.runtime.scriptSession("rt-1", [
      { outcome: "ok", payload: { summary: fenced(PROPOSAL) } },
      { outcome: "ok", payload: { summary: fenced({ ...PROPOSAL, title: "batch two" }) } },
    ]);
    await conductor.tick();
    await conductor.tick();
    const plan = mustExist(
      getPlan(
        ctx.db,
        mustExist(
          mustExist(getCampaign(ctx.db, campaign.id), "getCampaign(ctx.db, campaign.id)").last_plan_id,
          "getCampaign(ctx.db, campaign.id)!.last_plan_id",
        ),
      ),
      "getPlan(ctx.db, getCampaign(ctx.db, campaign.id)!.",
    );
    // Block the step and the plan, as a failed verification would.
    ctx.db.query("UPDATE steps SET status = 'blocked' WHERE plan_id = ?").run(plan.id);
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(plan.id);
    await conductor.tick();
    // A fixed clock gives identical timestamps, so order by insertion order.
    const latest = mustExistRow(
      rowOf<{ goal: string }>(
        ctx.db
          .query("SELECT goal FROM planning_requests WHERE campaign_id = ? ORDER BY rowid DESC LIMIT 1")
          .get(campaign.id),
      ),
      "row",
    );
    expect(latest.goal).toContain("Blocked and unresolved");
    expect(latest.goal).toContain("write the lexer");
  });

  test("parseCompletion only accepts an explicit complete flag", () => {
    expect(parseCompletion(fenced({ complete: true, reason: "x" }))).toEqual({ reason: "x" });
    expect(parseCompletion(fenced({ complete: false }))).toBeNull();
    expect(parseCompletion("nothing")).toBeNull();
  });
});
