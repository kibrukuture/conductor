import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { auditPlans, missingProofPlans, refusedBrowserCommands } from "#scripts/plan-final-check.ts";
import { classifyFinalGateFailure, runFinalGates } from "#src/capabilities/plans/application/final-gates.ts";
import { REPAIR_LEVEL_ORDER } from "#src/capabilities/plans/application/repair-levels.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { makeCtx, standInProject } from "#test/conductor-fixture.ts";

const CLEAN = JSON.stringify([{ kind: "command", command: "bun test --parallel=1 && bun run lint" }]);
const BROWSER = JSON.stringify([{ kind: "command", command: "bun test ./test/proofs/browser-dogfood.ts" }]);

describe("plan final check", () => {
  test("a browser command in a final check is refused", () => {
    expect(refusedBrowserCommands(BROWSER)).toEqual(["bun test ./test/proofs/browser-dogfood.ts"]);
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

  function gatedPlan(command: string) {
    const ctx = makeCtx({
      attach: true,
      config: {
        ...DEFAULT_CONFIG,
        models: { ...DEFAULT_CONFIG.models, roles: { ...DEFAULT_CONFIG.models.roles, plan: ["strong-model"] } },
      },
    });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "gate",
      goal: "never give up on the work",
      finalCheck: [{ kind: "command", command }],
      steps: [{ key: "s", title: "S", description: "plain", acceptance: [{ kind: "command", command: "true" }] }],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
    const gate = () =>
      runFinalGates({
        db: ctx.db,
        config: ctx.conductor.config,
        now: () => ctx.clock.now(),
        logger: ctx.conductor.logger,
        ownerId: "test",
        provenCommits: new Set(),
        ...standInProject,
      });
    const state = () =>
      mustExist(
        checkedRow(
          z.object({ status: z.string(), final_check_status: z.string(), final_check_kind: z.string().nullable() }),
          ctx.db.query("SELECT status, final_check_status, final_check_kind FROM plans WHERE id = ?").get(plan.id),
        ),
        "plan",
      );
    const repair = (round: number) =>
      checkedRow(
        z.object({ id: z.string(), description: z.string(), model: z.string().nullable() }),
        ctx.db
          .query("SELECT id, description, model FROM steps WHERE plan_id = ? AND key = ?")
          .get(plan.id, `final-repair-${round}`),
      );
    const finish = (round: number) => {
      ctx.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(repair(round)?.id ?? "");
      ctx.clock.advance(1000);
    };
    return { ctx, plan, gate, state, repair, finish };
  }

  test("the same failure never fails the plan: each unchanged round climbs the ladder, then it repeats", async () => {
    const { ctx, gate, state, repair, finish } = gatedPlan("false");
    const rounds = REPAIR_LEVEL_ORDER.length + 1;
    for (let round = 1; round <= rounds; round++) {
      expect(await gate()).toBe(1);
      expect(state()).toMatchObject({
        status: "active",
        final_check_status: "pending",
        final_check_kind: "deterministic",
      });
      expect(repair(round)?.description).toContain('"command":"false"');
      finish(round);
    }
    const rungs = ctx.db
      .query(
        "SELECT json_extract(after_json, '$.level') AS level FROM audit_log WHERE action = 'plan.final_check_repair_requested' ORDER BY id",
      )
      .all();
    expect(rungs).toEqual([...REPAIR_LEVEL_ORDER, "repair"].map((level) => ({ level })));
    expect(repair(2)?.description).toContain("research it deeply");
    const strongerModel = checkedRow(
      z.object({ model: z.string().nullable() }),
      ctx.db
        .query(
          "SELECT json_extract(after_json, '$.model') AS model FROM audit_log WHERE action = 'plan.final_check_repair_requested' AND json_extract(after_json, '$.level') = 'stronger_model'",
        )
        .get(),
    );
    expect(strongerModel?.model).toBe("strong-model");
    expect(repair(3)?.model).toBe(strongerModel?.model ?? null);
    expect(repair(1)?.model).toBeNull();
    expect(repair(4)?.description).toContain("solve it a different way");
    expect(state().status).toBe("active");
    expect(ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plan.final_check_failed'").get()).toEqual({
      n: 0,
    });
  });

  test("a failure that changes is progress: the next repair starts at the bottom rung", async () => {
    const { ctx, gate, finish } = gatedPlan('echo "failure $(cat round)"; exit 1');
    const marker = join(ctx.root, "round");
    writeFileSync(marker, "1");
    await gate();
    finish(1);
    await gate();
    finish(2);
    writeFileSync(marker, "2");
    await gate();
    const rungs = ctx.db
      .query(
        "SELECT json_extract(after_json, '$.level') AS level FROM audit_log WHERE action = 'plan.final_check_repair_requested' ORDER BY id",
      )
      .all();
    expect(rungs).toEqual([{ level: "repair" }, { level: "research" }, { level: "repair" }]);
  });

  test("an outside problem is waited out: no repair step, no failure", async () => {
    const { ctx, plan, gate, state } = gatedPlan(
      "echo 'npm ERR! getaddrinfo ENOTFOUND registry.npmjs.org' >&2; exit 1",
    );
    await gate();
    expect(state()).toMatchObject({ status: "active", final_check_status: "pending", final_check_kind: "transient" });
    expect(
      ctx.db.query("SELECT COUNT(*) AS n FROM steps WHERE plan_id = ? AND key LIKE 'final-repair-%'").get(plan.id),
    ).toEqual({ n: 0 });
  });

  test("a check that hangs every time goes to the agent instead of being retried for good", async () => {
    const { ctx, gate, repair } = gatedPlan("echo 'operation timed out'; exit 1");
    let rounds = 0;
    while (!repair(1) && rounds < 10) {
      await gate();
      rounds += 1;
      ctx.clock.advance(10 * 60_000);
    }
    expect(rounds).toBe(4);
    expect(repair(1)?.description).toContain("operation timed out");
  });

  test("a check that crashes is logged and waits before it runs again", async () => {
    const { ctx, plan, state } = gatedPlan("true");
    let calls = 0;
    const crashingGate = () =>
      runFinalGates({
        db: ctx.db,
        config: ctx.conductor.config,
        now: () => ctx.clock.now(),
        logger: ctx.conductor.logger,
        ownerId: "test",
        provenCommits: new Set(),
        ...standInProject,
        checkTarget: () => {
          calls += 1;
          throw new Error("checker crashed");
        },
      });
    await crashingGate();
    await crashingGate();
    expect(calls).toBe(1);
    expect(state()).toMatchObject({ status: "active", final_check_status: "pending" });
    const retry = checkedRow(
      z.object({ final_check_next_retry_at: z.number() }),
      ctx.db.query("SELECT final_check_next_retry_at FROM plans WHERE id = ?").get(plan.id),
    );
    expect(retry?.final_check_next_retry_at).toBeGreaterThan(ctx.clock.now());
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
      now: () => ctx.clock.now(),
      logger: ctx.conductor.logger,
      ownerId: "test",
      provenCommits: new Set(),
      ...standInProject,
    });
    expect(ran).toBe(1);
    const row = mustExist(
      checkedRow(
        z.object({
          status: z.string(),
          final_check_status: z.string(),
          final_check_kind: z.string().nullable(),
          final_check_next_retry_at: z.number().nullable(),
        }),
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
      now: () => ctx.clock.now(),
      logger: ctx.conductor.logger,
      ownerId: "test",
      provenCommits: new Set(),
      ...standInProject,
    });
    expect(ran).toBe(0);
    const waiting = mustExist(
      checkedRow(
        countRowSchema,
        ctx.db
          .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plan.final_check_waiting' AND entity_id = ?")
          .get(planId),
      ),
      "row",
    );
    expect(waiting.n).toBe(1);
    const plan = mustExist(
      checkedRow(
        z.object({ status: z.string(), final_check_status: z.string() }),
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
      now: () => ctx.clock.now(),
      logger: ctx.conductor.logger,
      ownerId: "test",
      provenCommits: new Set(),
      ...standInProject,
    });
    expect(ran).toBe(1);
    const lease = mustExist(
      checkedRow(
        z.object({ token: z.number(), status: z.string() }),
        ctx.db.query("SELECT token, status FROM effect_leases WHERE id = 'lease-expired'").get(),
      ),
      "lease",
    );
    expect(lease).toEqual({ token: 2, status: "done" });
  });
});
