import { describe, expect, test } from "bun:test";
import { auditPlans, missingProofPlans, refusedBrowserCommands } from "#scripts/plan-final-check.ts";
import {
  classifyFinalGateFailure,
  FINAL_REPAIR_LIMIT,
  runFinalGates,
} from "#src/capabilities/plans/application/final-gates.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { makeCtx, standInCompliantCheck } from "#test/helpers.ts";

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

  test("a deterministic failure goes back to the agent each round, then fails with its reason", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "deterministic gate",
      goal: "repair a real failure, then give up with a reason",
      finalCheck: [{ kind: "command", command: "false" }],
      steps: [{ key: "s", title: "S", description: "plain", acceptance: [{ kind: "command", command: "true" }] }],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
    const gate = () =>
      runFinalGates({
        db: ctx.db,
        config: ctx.conductor.config,
        now: ctx.clock.now(),
        logger: ctx.conductor.logger,
        ownerId: "test",
        checkTarget: standInCompliantCheck,
      });
    const state = () =>
      mustExist(
        rowOf<{ status: string; final_check_status: string; final_check_kind: string | null }>(
          ctx.db.query("SELECT status, final_check_status, final_check_kind FROM plans WHERE id = ?").get(plan.id),
        ),
        "plan",
      );
    for (let round = 1; round <= FINAL_REPAIR_LIMIT; round++) {
      expect(await gate()).toBe(1);
      expect(state()).toMatchObject({
        status: "active",
        final_check_status: "pending",
        final_check_kind: "deterministic",
      });
      const repair = rowOf<{ id: string; description: string }>(
        ctx.db
          .query("SELECT id, description FROM steps WHERE plan_id = ? AND key = ?")
          .get(plan.id, `final-repair-${round}`),
      );
      expect(repair?.description).toContain('"command":"false"');
      // The agent's repair step finishes; the gate runs again.
      ctx.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(repair?.id ?? "");
      ctx.clock.advance(1000);
    }
    expect(await gate()).toBe(1);
    expect(state()).toMatchObject({
      status: "blocked",
      final_check_status: "failed",
      final_check_kind: "deterministic",
    });
    expect(
      ctx.db.query("SELECT COUNT(*) AS n FROM steps WHERE plan_id = ? AND key LIKE 'final-repair-%'").get(plan.id),
    ).toEqual({ n: FINAL_REPAIR_LIMIT });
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
      checkTarget: standInCompliantCheck,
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

describe("the final gate claim", () => {
  function settledPlan(ctx: ReturnType<typeof makeCtx>): string {
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "claim",
      goal: "claim the gate",
      finalCheck: [{ kind: "command", command: "false" }],
      steps: [{ key: "s", title: "S", description: "plain", acceptance: [{ kind: "command", command: "true" }] }],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
    return plan.id;
  }

  function insertLease(ctx: ReturnType<typeof makeCtx>, planId: string, expiresAt: number, id: string): string {
    const key = `final:${planId}:1:no-head:1`;
    const now = ctx.clock.now();
    ctx.db
      .query(
        "INSERT INTO effect_leases (id, kind, entity_id, owner, token, acquired_at, heartbeat_at, expires_at, released_at, status, idempotency_key, outcome_json, created_at, updated_at) VALUES (?, 'final-gate', ?, 'other', 1, ?, ?, ?, NULL, 'active', ?, NULL, ?, ?)",
      )
      .run(id, planId, now, now, expiresAt, key, now, now);
    return key;
  }

  test("a live claim makes the second tick wait and records waiting_for_capacity", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = settledPlan(ctx);
    insertLease(ctx, planId, ctx.clock.now() + 60_000, "lease-live");
    const ran = await runFinalGates({
      db: ctx.db,
      config: ctx.conductor.config,
      now: ctx.clock.now(),
      logger: ctx.conductor.logger,
      ownerId: "test",
      checkTarget: standInCompliantCheck,
    });
    expect(ran).toBe(0);
    const waiting = mustExist(
      rowOf<{ n: number }>(
        ctx.db
          .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plan.final_check_waiting' AND entity_id = ?")
          .get(planId),
      ),
      "row",
    );
    expect(waiting.n).toBe(1);
    const plan = mustExist(
      rowOf<{ status: string; final_check_status: string }>(
        ctx.db.query("SELECT status, final_check_status FROM plans WHERE id = ?").get(planId),
      ),
      "plan",
    );
    expect(plan).toEqual({ status: "active", final_check_status: "pending" });
  });

  test("an expired claim is taken over with token + 1", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = settledPlan(ctx);
    insertLease(ctx, planId, ctx.clock.now() - 1_000, "lease-expired");
    const ran = await runFinalGates({
      db: ctx.db,
      config: ctx.conductor.config,
      now: ctx.clock.now(),
      logger: ctx.conductor.logger,
      ownerId: "test",
      checkTarget: standInCompliantCheck,
    });
    expect(ran).toBe(1);
    const lease = mustExist(
      rowOf<{ token: number; status: string }>(
        ctx.db.query("SELECT token, status FROM effect_leases WHERE id = 'lease-expired'").get(),
      ),
      "lease",
    );
    expect(lease).toEqual({ token: 2, status: "done" });
  });
});
