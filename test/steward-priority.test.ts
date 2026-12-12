import { describe, expect, test } from "bun:test";
import { selectNext } from "#src/capabilities/steward/application/policy.ts";
import { stewardView } from "#src/capabilities/steward/application/view.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

describe("the Steward priority order", () => {
  test("a higher-priority younger draft runs before an older normal draft", () => {
    const ctx = makeCtx({ attach: true });
    const older = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "older normal",
      goal: "older",
      steps: [{ key: "a", title: "a", description: "a", acceptance: [] }],
    });
    const younger = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "younger high",
      goal: "younger",
      steps: [{ key: "b", title: "b", description: "b", acceptance: [] }],
    });
    ctx.db.query("UPDATE plans SET priority = 20, created_at = ? WHERE id = ?").run(ctx.clock.now() - 1000, older.id);
    ctx.db.query("UPDATE plans SET priority = 10, created_at = ? WHERE id = ?").run(ctx.clock.now(), younger.id);
    const view = stewardView(ctx.db, ctx.workspaceId, ctx.clock.now());
    if (!view) throw new Error("no steward view");
    expect(selectNext(ctx.db, view)).toEqual({ planId: younger.id });
  });
});
