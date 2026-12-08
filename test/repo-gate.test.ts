import { describe, expect, test } from "bun:test";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, parseJson } from "#src/shared/core.ts";
import { includeRepoGate } from "#src/shared/gates.ts";
import { makeCtx } from "#test/helpers.ts";

const STEP = {
  key: "one",
  title: "one",
  description: "one",
  acceptance: [{ kind: "command", command: "true" }],
};

describe("repo gate", () => {
  test("the gate is prepended and never duplicated", () => {
    const gate = DEFAULT_CONFIG.policy.repoGateCommand;
    expect(includeRepoGate([], gate)).toEqual([{ kind: "command", command: gate }]);
    const custom = { kind: "command" as const, command: "echo custom" };
    expect(includeRepoGate([custom], gate)).toEqual([{ kind: "command", command: gate }, custom]);
    expect(includeRepoGate([{ kind: "command", command: gate }], gate)).toHaveLength(1);
  });

  test("createPlan stores the gate even when the caller supplies none", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "gate", goal: "gate", steps: [STEP] });
    const stored = mustExist(getPlan(ctx.db, plan.id), "plan");
    const criteria = parseJson<{ kind: string; command?: string }[]>(stored.final_check_json, []);
    expect(criteria[0]).toEqual({ kind: "command", command: "true" });
    expect(stored.final_check_status).toBe("pending");
  });

  test("a caller cannot remove the gate", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "gate",
      goal: "gate",
      steps: [STEP],
      finalCheck: [{ kind: "command", command: "echo custom" }],
    });
    const stored = mustExist(getPlan(ctx.db, plan.id), "plan");
    const criteria = parseJson<{ kind: string; command?: string }[]>(stored.final_check_json, []);
    expect(criteria.map((entry) => entry.command)).toEqual(["true", "echo custom"]);
  });
});
