import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { retryPlanningRequest, settlePlanningRequest } from "#src/capabilities/plans/index.ts";
import { createPlanningRequest, getPlanningRequest, updatePlanningRequest } from "#src/engine/domain.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

function failedRequest(ctx: ReturnType<typeof makeCtx>, goal: string): string {
  const request = createPlanningRequest(ctx.db, {
    id: `req-${Math.random().toString(36).slice(2)}`,
    sessionId: ctx.sessionId,
    goal,
    now: ctx.clock.now(),
  });
  updatePlanningRequest(ctx.db, request.id, { status: "failed", error: "no fenced json block found" }, ctx.clock.now());
  return request.id;
}

function fenced(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

describe("retrying a failed planning request", () => {
  test("the failed row is closed with the new request id and the prompt is sent again", async () => {
    const ctx = makeCtx({ attach: true });
    const failedId = failedRequest(ctx, "Campaign goal: make the graph live");
    const result = await retryPlanningRequest(ctx.conductor, {
      requestId: failedId,
      actor: "test",
      reason: "reply was cut at 2000 characters",
    });
    expect(result.replayed).toBe(false);
    const failed = mustExist(getPlanningRequest(ctx.db, failedId), "failed");
    expect(failed.status).toBe("cancelled");
    expect(failed.retry_request_id).toBe(result.requestId);
    const retry = mustExist(getPlanningRequest(ctx.db, result.requestId), "retry");
    expect(retry.status).toBe("pending");
    expect(retry.goal).toBe("Campaign goal: make the graph live");
    expect(retry.session_id).toBe(ctx.sessionId);
    const audit = mustExist(
      checkedRow(
        z.object({ after_json: z.string() }),
        ctx.db
          .query("SELECT after_json FROM audit_log WHERE action = 'planning.retried' AND entity_id = ?")
          .get(failedId),
      ),
      "audit",
    );
    expect(audit.after_json).toContain(result.requestId);
  });

  test("a second retry returns the first retry instead of sending twice", async () => {
    const ctx = makeCtx({ attach: true });
    const failedId = failedRequest(ctx, "goal");
    const first = await retryPlanningRequest(ctx.conductor, { requestId: failedId, actor: "test", reason: "first" });
    const second = await retryPlanningRequest(ctx.conductor, { requestId: failedId, actor: "test", reason: "second" });
    expect(second).toEqual({ requestId: first.requestId, replayed: true });
    const count = mustExist(
      checkedRow(
        countRowSchema,
        ctx.db
          .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'planning.retried' AND entity_id = ?")
          .get(failedId),
      ),
      "count",
    );
    expect(count.n).toBe(1);
  });

  test("a request that is not failed is refused", async () => {
    const ctx = makeCtx({ attach: true });
    const request = createPlanningRequest(ctx.db, {
      id: "req-pending",
      sessionId: ctx.sessionId,
      goal: "goal",
      now: ctx.clock.now(),
    });
    let message = "";
    try {
      await retryPlanningRequest(ctx.conductor, { requestId: request.id, actor: "test", reason: "why" });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("retry needs failed");
  });

  test("a retried request settles a proposal over 2000 characters into a draft", async () => {
    const ctx = makeCtx({ attach: true });
    const failedId = failedRequest(ctx, "goal");
    const retry = await retryPlanningRequest(ctx.conductor, { requestId: failedId, actor: "test", reason: "cut" });
    const request = mustExist(getPlanningRequest(ctx.db, retry.requestId), "request");
    const proposal = {
      title: "A long plan",
      goal: "x".repeat(3000),
      steps: [
        {
          key: "one",
          title: "One",
          description: "One",
          acceptance: [{ kind: "command", command: "bun test test/one.test.ts" }],
          dependsOn: [],
        },
      ],
    };
    settlePlanningRequest(ctx.conductor, request, { summary: fenced(proposal) }, ctx.clock.now());
    const settled = mustExist(getPlanningRequest(ctx.db, retry.requestId), "settled");
    expect(settled.status).toBe("draft_created");
    const planId = mustExist(settled.plan_id, "plan id");
    const audit = mustExist(
      checkedRow(
        z.object({ after_json: z.string() }),
        ctx.db
          .query("SELECT after_json FROM audit_log WHERE action = 'planning.draft_created' AND entity_id = ?")
          .get(retry.requestId),
      ),
      "audit",
    );
    expect(audit.after_json).toContain(planId);
  });
});
