import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { listPlans } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { messageOf, rejectionOf } from "#test/checked-reads.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

const PROPOSAL = {
  title: "add a health endpoint",
  goal: "Expose /health",
  steps: [
    {
      key: "route",
      title: "add the route",
      description: "Return {ok:true} from /health",
      acceptance: [{ kind: "command", command: "bun test" }],
    },
    {
      key: "test",
      title: "test the route",
      description: "Assert 200 and the body",
      dependsOn: ["route"],
      acceptance: [{ kind: "command", command: "bun test" }],
    },
  ],
};

const fenced = (value: unknown) => `Here is the plan:\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

describe("planning turn", () => {
  let ctx: TestCtx;
  beforeEach(() => {
    ctx = makeCtx({ attach: true });
  });

  test("a valid reply creates a draft plan", async () => {
    ctx.runtime.scriptSession("rt-1", [{ outcome: "ok", payload: { summary: fenced(PROPOSAL) } }]);
    const { requestId } = await ctx.conductor.proposePlan({ sessionId: ctx.sessionId, goal: "add /health" });
    await ctx.conductor.tick();

    const request = mustExistRow(
      checkedRow(
        z.object({ status: z.string(), plan_id: z.string(), error: z.string().nullable() }),
        ctx.db.query("SELECT * FROM planning_requests WHERE id = ?").get(requestId),
      ),
      "row",
    );
    expect(request.status).toBe("draft_created");
    expect(request.error).toBeNull();
    const plan = mustExist(
      listPlans(ctx.db).find((p) => p.id === request.plan_id),
      "listPlans(ctx.db).find((p) => p.id === request.pla",
    );
    expect(plan.title).toBe("add a health endpoint");
    expect(plan.status).toBe("active");
    expect(ctx.db.query("SELECT COUNT(*) AS n FROM steps WHERE plan_id = ?").get(plan.id)).toEqual({ n: 2 });
  });

  test("a malformed reply marks the request failed and creates nothing", async () => {
    ctx.runtime.scriptSession("rt-1", [{ outcome: "ok", payload: { summary: "I could not make a plan." } }]);
    const { requestId } = await ctx.conductor.proposePlan({ sessionId: ctx.sessionId, goal: "add /health" });
    await ctx.conductor.tick();

    const request = mustExistRow(
      checkedRow(
        z.object({ status: z.string(), error: z.string().nullable() }),
        ctx.db.query("SELECT * FROM planning_requests WHERE id = ?").get(requestId),
      ),
      "row",
    );
    expect(request.status).toBe("failed");
    expect(request.error).toContain("fenced json");
    expect(listPlans(ctx.db).length).toBe(0);
  });

  test("a proposal that fails validation is recorded as failed", async () => {
    ctx.runtime.scriptSession("rt-1", [
      {
        outcome: "ok",
        payload: { summary: fenced({ ...PROPOSAL, steps: [{ ...PROPOSAL.steps[0], acceptance: [] }] }) },
      },
    ]);
    const { requestId } = await ctx.conductor.proposePlan({ sessionId: ctx.sessionId, goal: "add /health" });
    await ctx.conductor.tick();
    const request = mustExistRow(
      checkedRow(
        z.object({ status: z.string(), error: z.string() }),
        ctx.db.query("SELECT * FROM planning_requests WHERE id = ?").get(requestId),
      ),
      "row",
    );
    expect(request.status).toBe("failed");
    expect(request.error).toContain("acceptance");
  });

  test("leaves the request pending until a reply arrives", async () => {
    ctx.runtime.scriptSession("rt-1", [{ outcome: "ok", payload: {} }]);
    const { requestId } = await ctx.conductor.proposePlan({ sessionId: ctx.sessionId, goal: "add /health" });
    // A turn with no summary settles as failed only if turn_completed fires.
    const before = mustExistRow(
      checkedRow(
        z.object({ status: z.string() }),
        ctx.db.query("SELECT status FROM planning_requests WHERE id = ?").get(requestId),
      ),
      "row",
    );
    expect(before.status).toBe("pending");
  });

  test("a failed send marks the request failed instead of leaving it pending", async () => {
    class BrokenSendRuntime extends FakeRuntime {
      override async sendPrompt(): Promise<never> {
        await Promise.resolve();
        throw new Error("send failed");
      }
    }
    const runtime = new BrokenSendRuntime({ now: () => ctx.clock.now() });
    runtime.addSession("rt-1", "ws");
    const conductor = new Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: ctx.root,
    });
    const failure = await rejectionOf(conductor.proposePlan({ sessionId: ctx.sessionId, goal: "x" }));
    expect(messageOf(failure)).toMatch(/send failed/);
    const request = mustExistRow(
      checkedRow(
        z.object({ status: z.string(), error: z.string() }),
        ctx.db.query("SELECT status, error FROM planning_requests ORDER BY rowid DESC LIMIT 1").get(),
      ),
      "row",
    );
    expect(request.status).toBe("failed");
    expect(request.error).toContain("send failed");
  });

  test("an unattached session cannot start a planning turn", async () => {
    const other = makeCtx();
    const failure = await rejectionOf(other.conductor.proposePlan({ sessionId: other.sessionId, goal: "x" }));
    expect(messageOf(failure)).toMatch(/not attached/);
  });
});
