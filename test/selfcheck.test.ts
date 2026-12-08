import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mustExist, mustExist as mustExistRow, row as rowOf } from "#src/shared/core.ts";
import { selfCheck } from "#src/telemetry/selfcheck.ts";
import { makeCtx } from "#test/helpers.ts";

describe("self check", () => {
  test("finds and repairs every seeded problem, then reports clean", async () => {
    const ctx = makeCtx({ attach: true });
    const now = ctx.clock.now();
    // An expired lease.
    ctx.clock.advance(61_000);
    // A blocked plan with a ready step.
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [], maxAttempts: 1 }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    ctx.db.query("UPDATE steps SET status = 'ready', attempt_count = max_attempts WHERE plan_id = ?").run(plan.id);
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(plan.id);
    // A stale pending planning request.
    ctx.db
      .query(
        "INSERT INTO planning_requests (id, session_id, goal, status, created_at, updated_at) VALUES ('pr1', ?, 'g', 'pending', ?, ?)",
      )
      .run(ctx.sessionId, now - 7_200_000, now - 7_200_000);
    // An expired model cooldown.
    ctx.db
      .query("INSERT INTO model_health (model, failures, cooldown_until, updated_at) VALUES ('m1', 3, ?, ?)")
      .run(now - 1000, now - 1000);
    // A stale outbox lock.
    ctx.db
      .query(
        `INSERT INTO outbox (id, topic, payload_json, status, attempts, available_at, locked_until, created_at, updated_at)
         VALUES ('o1', 'test', '{}', 'processing', 1, 0, ?, 0, 0)`,
      )
      .run(now - 60_000);
    // A daemon lock held by a dead pid.
    mkdirSync(join(ctx.root, ".conductor"), { recursive: true });
    writeFileSync(join(ctx.root, ".conductor", "daemon.lock"), "999999");

    const first = selfCheck(ctx.conductor, { fix: true });
    const byName = (name: string) =>
      mustExist(
        first.find((r) => r.name === name),
        "first.find((r) => r.name === name)",
      );
    expect(byName("database integrity").status).toBe("ok");
    expect(byName("leases").status).toBe("fixed");
    expect(byName("blocked plans with ready work").status).toBe("fixed");
    expect(byName("stale planning requests").status).toBe("fixed");
    expect(byName("model cooldowns").status).toBe("fixed");
    expect(byName("outbox locks").status).toBe("fixed");
    expect(byName("attempt budgets").status).toBe("fixed");
    expect(byName("daemon lock").status).toBe("fixed");
    expect(first.some((r) => r.status === "blocked")).toBe(false);

    const second = selfCheck(ctx.conductor, { fix: true });
    expect(second.filter((r) => r.status !== "ok")).toEqual([]);
  });

  test("dry run reports without changing anything", async () => {
    await Promise.resolve();
    const ctx = makeCtx({ attach: true });
    ctx.clock.advance(61_000);
    const before = mustExistRow(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM leases WHERE released_at IS NULL").get()),
      "row",
    );
    const results = selfCheck(ctx.conductor, { fix: false });
    expect(
      mustExist(
        results.find((r) => r.name === "leases"),
        "results.find((r) => r.name ===  leases )",
      ).status,
    ).toBe("blocked");
    const after = mustExistRow(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM leases WHERE released_at IS NULL").get()),
      "row",
    );
    expect(after.n).toBe(before.n);
  });
});
