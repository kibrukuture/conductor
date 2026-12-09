import { describe, expect, test } from "bun:test";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { advanceStewardState } from "#src/capabilities/steward/application/advance.ts";
import { readStewardState } from "#src/capabilities/steward/application/state.ts";
import type { LandedPorts } from "#src/capabilities/steward/domain/landed.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

const STEP = {
  key: "s1",
  title: "one",
  description: "one",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function fakePorts(): LandedPorts {
  return {
    localBranchExists: () => false,
    originBranchExists: () => false,
    isAncestor: () => true,
    findOpenPr: () => Promise.resolve(null),
    findMergedPr: () => Promise.resolve(null),
  };
}

function advanceCtx() {
  return makeCtx({
    attach: true,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true, repoGateCommand: "true" },
    },
  });
}

function createPlan(target: ReturnType<typeof advanceCtx>, title: string) {
  return target.conductor.createPlan({
    sessionId: target.sessionId,
    title,
    goal: "goal",
    steps: [STEP],
  });
}

describe("the prior-merge refusal", () => {
  test("an unmerged prior branch refuses the handoff and records it", async () => {
    const ctx = advanceCtx();
    const prior = createPlan(ctx, "prior");
    ctx.db.query("UPDATE plans SET status = 'blocked', base_commit = 'base-sha' WHERE id = ?").run(prior.id);
    const draft = createPlan(ctx, "draft");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, draft.id)?.status).toBe("draft");
    const decision = mustExist(
      rowOf<{ action: string; reason: string | null }>(
        ctx.db.query("SELECT action, reason FROM steward_decisions ORDER BY created_at DESC LIMIT 1").get(),
      ),
      "decision",
    );
    expect(decision.action).toBe("refused");
    expect(decision.reason).toContain("unmerged branch");
    expect(readStewardState(ctx.db, ctx.workspaceId)?.consecutiveFailures).toBe(1);
    expect(
      mustExist(
        rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM plans WHERE status = 'active'").get()),
        "row",
      ).n,
    ).toBe(0);
  });
});
