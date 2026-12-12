import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { ConductorError, mustExist as mustExistRow } from "#src/shared/core.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

describe("reconnect taxonomy", () => {
  test("rematerializeLostSessions swaps runtime_session_id in place", async () => {
    const ctx = makeCtx({ attach: true });
    const originalGet = ctx.runtime.getSession.bind(ctx.runtime);
    ctx.runtime.getSession = async (id: string) => {
      if (id === "rt-1") throw new ConductorError("not_found", "thread gone");
      return originalGet(id);
    };
    ctx.runtime.createSession = async (workspace) => {
      await Promise.resolve();
      return {
        id: "rt-new",
        runtime: "opencode",
        workspaceId: workspace.id,
        status: "busy",
      };
    };
    const conductor = new Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.runtime,
      workspaceRoot: ctx.root,
      config: {
        ...DEFAULT_CONFIG,
      },
    });
    const plan = conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "reattach",
      goal: "survive a lost thread",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    conductor.submitPlan(plan.id);

    const result = await conductor.rematerializeLostSessions();
    expect(result.replaced).toBe(1);
    const row = mustExistRow(
      checkedRow(
        z.object({ runtime_session_id: z.string() }),
        ctx.db.query("SELECT runtime_session_id FROM sessions WHERE id = ?").get(ctx.sessionId),
      ),
      "row",
    );
    expect(row.runtime_session_id).toBe("rt-new");
    const audit = mustExistRow(
      checkedRow(
        countRowSchema,
        ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.rematerialized'").get(),
      ),
      "row",
    );
    expect(audit.n).toBe(1);
  });
});
