import { describe, expect, test } from "bun:test";
import { auditPlans, missingProofPlans, refusedBrowserCommands } from "#scripts/plan-final-check.ts";
import { classifyFinalGateFailure, runFinalGates } from "#src/capabilities/plans/application/final-gates.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

const CLEAN = JSON.stringify([{ kind: "command", command: "bun test --parallel=1 && bun run lint:strict" }]);
const BROWSER = JSON.stringify([{ kind: "command", command: "bun test test/browser-dogfood.test.ts" }]);

describe("plan final check", () => {
  test("a browser command in a final check is refused", () => {
    expect(refusedBrowserCommands(BROWSER)).toEqual(["bun test test/browser-dogfood.test.ts"]);
    expect(refusedBrowserCommands(CLEAN)).toEqual([]);
  });

  test("an active plan that changes a proof area needs its own proof step", () => {
    const browserPlan = {
      id: "plan-a",
      status: "active",
      finalCheckJson: CLEAN,
      steps: [
        {
          planId: "plan-a",
          title: "Change the browser proof",
          description: "refactor chromium launch",
          acceptanceJson: JSON.stringify([{ kind: "command", command: "bun test test/browser-proof.test.ts" }]),
        },
      ],
    };
    expect(missingProofPlans([browserPlan])).toEqual(["plan-a"]);

    const withProof = {
      ...browserPlan,
      steps: [
        ...browserPlan.steps,
        {
          planId: "plan-a",
          title: "Run the proof",
          description: "run the real browser proof once",
          acceptanceJson: JSON.stringify([{ kind: "command", command: "bun run proof:browser" }]),
        },
      ],
    };
    expect(missingProofPlans([withProof])).toEqual([]);
    expect(auditPlans([withProof])).toEqual({ refused: [], missingProof: [] });
  });

  test("a terminal plan is history and keeps its browser final check", () => {
    const done = {
      id: "plan-old",
      status: "done",
      finalCheckJson: BROWSER,
      steps: [],
    };
    expect(missingProofPlans([done])).toEqual([]);
    expect(auditPlans([done]).refused).toHaveLength(1);
  });
});

describe("the final gate classifier", () => {
  test("a timeout is transient and a failed assertion is deterministic", () => {
    expect(classifyFinalGateFailure("default suite failed: exceeded 1000000 ms", "")).toBe("transient");
    expect(classifyFinalGateFailure("command: exit 1, expected 0", "test failed")).toBe("deterministic");
  });

  test("a deterministic failure blocks and names the output", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "deterministic gate",
      goal: "block on a real failure",
      finalCheck: [{ kind: "command", command: "false" }],
      steps: [{ key: "s", title: "S", description: "plain", acceptance: [{ kind: "command", command: "true" }] }],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
    const ran = await runFinalGates({
      db: ctx.db,
      config: ctx.conductor.config,
      now: ctx.clock.now(),
      logger: ctx.conductor.logger,
      ownerId: "test",
    });
    expect(ran).toBe(1);
    const row = mustExist(
      rowOf<{ status: string; final_check_status: string; final_check_kind: string | null }>(
        ctx.db.query("SELECT status, final_check_status, final_check_kind FROM plans WHERE id = ?").get(plan.id),
      ),
      "plan",
    );
    expect(row).toMatchObject({
      status: "blocked",
      final_check_status: "failed",
      final_check_kind: "deterministic",
    });
  });

  test("a timeout stays pending with a retry time and keeps the plan active", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "transient gate",
      goal: "retry a timeout",
      finalCheck: [{ kind: "command", command: "sleep 1", timeoutMs: 50 }],
      steps: [{ key: "s", title: "S", description: "plain", acceptance: [{ kind: "command", command: "true" }] }],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
    const ran = await runFinalGates({
      db: ctx.db,
      config: ctx.conductor.config,
      now: ctx.clock.now(),
      logger: ctx.conductor.logger,
      ownerId: "test",
    });
    expect(ran).toBe(1);
    const row = mustExist(
      rowOf<{
        status: string;
        final_check_status: string;
        final_check_kind: string | null;
        final_check_next_retry_at: number | null;
      }>(
        ctx.db
          .query(
            "SELECT status, final_check_status, final_check_kind, final_check_next_retry_at FROM plans WHERE id = ?",
          )
          .get(plan.id),
      ),
      "plan",
    );
    expect(row.status).toBe("active");
    expect(row.final_check_status).toBe("pending");
    expect(row.final_check_kind).toBe("transient");
    expect(row.final_check_next_retry_at).toBeGreaterThan(ctx.clock.now());
  });
});
