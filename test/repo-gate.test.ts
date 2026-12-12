import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, parseJson, unknownList } from "#src/shared/core.ts";
import { checkedJson } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const STEP = {
  key: "one",
  title: "one",
  description: "one",
  acceptance: [{ kind: "command", command: "true" }],
};

/**
 * There is no configurable gate command any more: the Conductor check always
 * runs in the final gate, and a plan's own criteria only add to it.
 */
describe("the final check criteria", () => {
  test("the config has no gate command a target could set", () => {
    expect("repoGateCommand" in DEFAULT_CONFIG.policy).toBe(false);
  });

  test("createPlan stores no command when the caller supplies none", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "gate", goal: "gate", steps: [STEP] });
    const stored = mustExist(getPlan(ctx.db, plan.id), "plan");
    expect(unknownList(parseJson(stored.final_check_json))).toEqual([]);
    expect(stored.final_check_status).toBe("pending");
  });

  test("a caller's criteria are stored as given, as extras", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "gate",
      goal: "gate",
      steps: [STEP],
      finalCheck: [{ kind: "command", command: "echo custom" }],
    });
    const stored = mustExist(getPlan(ctx.db, plan.id), "plan");
    const criteria = checkedJson(
      z.array(z.object({ kind: z.string(), command: z.string().optional() })),
      stored.final_check_json,
      [],
    );
    expect(criteria.map((entry) => entry.command)).toEqual(["echo custom"]);
  });
});
