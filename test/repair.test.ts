import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { repair } from "#src/capabilities/repairs/index.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

const STEP = {
  key: "s1",
  title: "first",
  description: "do the work",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function setup() {
  const ctx = makeCtx({ attach: true });
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "repair",
    goal: "repair the block",
    steps: [STEP],
  });
  const step = mustExist(
    rowOf<{ id: string }>(ctx.db.query("SELECT id FROM steps WHERE plan_id = ?").get(plan.id)),
    "step",
  );
  return { ctx, plan, step, host: { db: ctx.db, now: ctx.clock.now() } };
}

describe("the repair command", () => {
  test("unblock moves a blocked step to ready and records one repairs row", () => {
    const { ctx, step, host } = setup();
    ctx.db.query("UPDATE steps SET status = 'blocked' WHERE id = ?").run(step.id);
    const outcome = repair(host, {
      entity: "step",
      entityId: step.id,
      action: "unblock",
      actor: "test",
      reason: "clear the block",
    });
    expect(outcome.status).toBe("repaired");
    expect(outcome.repair).toMatchObject({
      entity_type: "step",
      entity_id: step.id,
      action: "unblock",
      from_status: "blocked",
      to_status: "ready",
      actor: "test",
      reason: "clear the block",
      attempt: 1,
    });
    expect(
      mustExist(rowOf<{ status: string }>(ctx.db.query("SELECT status FROM steps WHERE id = ?").get(step.id)), "row")
        .status,
    ).toBe("ready");
    const auditRow = mustExist(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'repair.applied'").get()),
      "row",
    );
    expect(auditRow.n).toBe(1);
  });

  test("a missing reason is refused", () => {
    const { step, host } = setup();
    expect(() =>
      repair(host, { entity: "step", entityId: step.id, action: "unblock", actor: "test", reason: "" }),
    ).toThrow(/reason/);
  });

  test("a replay returns the first row and changes nothing", () => {
    const { ctx, step, host } = setup();
    ctx.db.query("UPDATE steps SET status = 'blocked' WHERE id = ?").run(step.id);
    const first = repair(host, {
      entity: "step",
      entityId: step.id,
      action: "complete",
      actor: "test",
      reason: "the work is done",
    });
    const second = repair(host, {
      entity: "step",
      entityId: step.id,
      action: "complete",
      actor: "test",
      reason: "the work is done",
    });
    expect(first.status).toBe("repaired");
    expect(second.status).toBe("replayed");
    expect(second.repair.id).toBe(first.repair.id);
    const count = mustExist(rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM repairs").get()), "row");
    expect(count.n).toBe(1);
  });

  test("an action outside its from-state is refused", () => {
    const { ctx, step, host } = setup();
    ctx.db.query("UPDATE steps SET status = 'pending' WHERE id = ?").run(step.id);
    expect(() =>
      repair(host, {
        entity: "step",
        entityId: step.id,
        action: "complete",
        actor: "test",
        reason: "not allowed",
      }),
    ).toThrow(/needs/);
  });

  test("retry-final reopens a blocked plan with a pending final check", () => {
    const { ctx, plan, host } = setup();
    ctx.db.query("UPDATE plans SET status = 'blocked', final_check_status = 'failed' WHERE id = ?").run(plan.id);
    const outcome = repair(host, {
      entity: "plan",
      entityId: plan.id,
      action: "retry-final",
      actor: "test",
      reason: "the gate timed out",
    });
    expect(outcome.status).toBe("repaired");
    const row = mustExist(
      rowOf<{ status: string; final_check_status: string; final_check_attempts: number }>(
        ctx.db.query("SELECT status, final_check_status, final_check_attempts FROM plans WHERE id = ?").get(plan.id),
      ),
      "row",
    );
    expect(row).toEqual({ status: "active", final_check_status: "pending", final_check_attempts: 0 });
  });

  test("finish retry moves a failed finish to pending", () => {
    const { ctx, plan, host } = setup();
    ctx.db
      .query(
        "INSERT OR IGNORE INTO plan_finish (plan_id, finish_status, created_at, updated_at) VALUES (?, 'failed', ?, ?)",
      )
      .run(plan.id, ctx.clock.now(), ctx.clock.now());
    ctx.db.query("UPDATE plan_finish SET finish_status = 'failed' WHERE plan_id = ?").run(plan.id);
    const outcome = repair(host, {
      entity: "finish",
      entityId: plan.id,
      action: "retry",
      actor: "test",
      reason: "the gate went green",
    });
    expect(outcome.status).toBe("repaired");
    const row = mustExist(
      rowOf<{ finish_status: string }>(
        ctx.db.query("SELECT finish_status FROM plan_finish WHERE plan_id = ?").get(plan.id),
      ),
      "row",
    );
    expect(row.finish_status).toBe("pending");
  });

  test("the command line refuses an empty reason with exit 1", () => {
    const root = resolve(import.meta.dir, "..");
    const result = Bun.spawnSync(
      ["bun", "bin/conductor.ts", "repair", "plan", "01M9NONEXISTENT", "--action", "retry-final", "--reason", ""],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(1);
  });
});
