import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { advanceStewardState } from "#src/capabilities/steward/application/advance.ts";
import type { LandedPorts } from "#src/capabilities/steward/domain/landed.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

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
      policy: { ...DEFAULT_CONFIG.policy },
    },
  });
}

describe("the empty Steward pool", () => {
  test("an empty pool records pool_empty without an exception", async () => {
    const ctx = advanceCtx();
    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    const decision = mustExist(
      checkedRow(
        z.object({ action: z.string(), reason: z.string().nullable() }),
        ctx.db.query("SELECT action, reason FROM steward_decisions ORDER BY created_at DESC LIMIT 1").get(),
      ),
      "decision",
    );
    expect(decision.action).toBe("pool_empty");
    expect(decision.reason).toBe("no eligible draft");
  });

  test("a repeated empty tick does not grow the ledger", async () => {
    const ctx = advanceCtx();
    await advanceStewardState(ctx.conductor, fakePorts());
    await advanceStewardState(ctx.conductor, fakePorts());
    expect(
      mustExist(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM steward_decisions").get()), "row").n,
    ).toBe(1);
  });
});
