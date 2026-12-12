import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { repair } from "#src/capabilities/repairs/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRow, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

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
    checkedRow(idRowSchema, ctx.db.query("SELECT id FROM steps WHERE plan_id = ?").get(plan.id)),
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
      mustExist(
        checkedRow(
          z.object({ status: z.string() }),
          ctx.db.query("SELECT status FROM steps WHERE id = ?").get(step.id),
        ),
        "row",
      ).status,
    ).toBe("ready");
    const auditRow = mustExist(
      checkedRow(
        countRowSchema,
        ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'repair.applied'").get(),
      ),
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
    const count = mustExist(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM repairs").get()), "row");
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
      checkedRow(
        z.object({ status: z.string(), final_check_status: z.string(), final_check_attempts: z.number() }),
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
      checkedRow(
        z.object({ finish_status: z.string() }),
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
      { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env } },
    );
    expect(result.exitCode).toBe(1);
  });

  test("rebind moves a stale step to its trailer commit through the truth path", () => {
    const root = mkdtempSync(join(tmpdir(), "repair-rebind-"));
    const git = (args: readonly string[]): string => {
      const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
      if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
      return run.stdout.toString().trim();
    };
    git(["init", "-q", "-b", "master"]);
    git(["config", "user.email", "conductor@local"]);
    git(["config", "user.name", "Conductor"]);
    writeFileSync(join(root, "base.txt"), "base\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);
    const base = git(["rev-parse", "HEAD"]);
    const ctx = makeCtx({ root, attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "rebind",
      goal: "rebind the stale step",
      steps: [STEP],
    });
    const step = mustExist(
      checkedRow(idRowSchema, ctx.db.query("SELECT id FROM steps WHERE plan_id = ?").get(plan.id)),
      "step",
    );
    const branch = `conductor/${plan.id}`;
    git(["checkout", "-q", branch]);
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", `fix\n\nConductor-Step: ${step.id}`]);
    const commit = git(["rev-parse", "HEAD"]);
    ctx.db.query("UPDATE plans SET branch = ?, base_commit = ? WHERE id = ?").run(branch, base, plan.id);
    ctx.db.query("UPDATE steps SET status = 'stale' WHERE id = ?").run(step.id);
    ctx.db
      .query(
        "INSERT INTO runs (id, step_id, session_id, attempt, status, result_commit, created_at, updated_at) VALUES ('old-run', ?, ?, 1, 'succeeded', ?, ?, ?)",
      )
      .run(step.id, ctx.sessionId, base, ctx.clock.now(), ctx.clock.now());

    const outcome = repair(
      { db: ctx.db, now: ctx.clock.now() },
      { entity: "step", entityId: step.id, action: "rebind", actor: "test", reason: "the trailer commit is reachable" },
    );
    expect(outcome.status).toBe("repaired");
    expect(outcome.repair).toMatchObject({ from_status: "stale", to_status: "done", action: "rebind" });
    expect(
      mustExist(
        checkedRow(
          z.object({ status: z.string() }),
          ctx.db.query("SELECT status FROM steps WHERE id = ?").get(step.id),
        ),
        "row",
      ).status,
    ).toBe("done");
    expect(
      mustExist(
        checkedRow(
          z.object({ result_commit: z.string().nullable() }),
          ctx.db.query("SELECT result_commit FROM runs WHERE id = 'old-run'").get(),
        ),
        "run",
      ).result_commit,
    ).toBe(commit);
  });

  test("adopt-merge records the merge commit", () => {
    const { ctx, plan, host } = setup();
    ctx.db.query("UPDATE plan_finish SET finish_status = 'waiting' WHERE plan_id = ?").run(plan.id);
    const outcome = repair(host, {
      entity: "finish",
      entityId: plan.id,
      action: "adopt-merge",
      actor: "test",
      reason: "the merge exists",
      evidence: { mergeCommit: "abc123" },
    });
    expect(outcome.status).toBe("repaired");
    const row = mustExist(
      checkedRow(
        z.object({ finish_status: z.string(), finish_merge_commit: z.string().nullable() }),
        ctx.db.query("SELECT finish_status, finish_merge_commit FROM plan_finish WHERE plan_id = ?").get(plan.id),
      ),
      "row",
    );
    expect(row).toEqual({ finish_status: "merged", finish_merge_commit: "abc123" });
  });

  test("adopt-merge without a merge commit is refused", () => {
    const { ctx, plan, host } = setup();
    ctx.db.query("UPDATE plan_finish SET finish_status = 'waiting' WHERE plan_id = ?").run(plan.id);
    expect(() =>
      repair(host, {
        entity: "finish",
        entityId: plan.id,
        action: "adopt-merge",
        actor: "test",
        reason: "no commit",
      }),
    ).toThrow(/mergeCommit/);
  });

  test("daemon reload moves a ready instance to starting", () => {
    const { ctx, host } = setup();
    ctx.db
      .query(
        "INSERT INTO daemon_instances (id, pid, started_at, loaded_commit, heartbeat_at, status, created_at, updated_at) VALUES ('d1', 1, ?, 'abc', ?, 'ready', ?, ?)",
      )
      .run(ctx.clock.now(), ctx.clock.now(), ctx.clock.now(), ctx.clock.now());
    const outcome = repair(host, {
      entity: "daemon",
      entityId: "d1",
      action: "reload",
      actor: "test",
      reason: "load the new commit",
    });
    expect(outcome.status).toBe("repaired");
    expect(
      mustExist(
        checkedRow(
          z.object({ status: z.string() }),
          ctx.db.query("SELECT status FROM daemon_instances WHERE id = 'd1'").get(),
        ),
        "row",
      ).status,
    ).toBe("starting");
  });

  test("rebind without a reachable trailer commit is refused", () => {
    const { ctx, plan, step, host } = setup();
    ctx.db.query("UPDATE plans SET branch = 'conductor/none', base_commit = NULL WHERE id = ?").run(plan.id);
    ctx.db.query("UPDATE steps SET status = 'stale' WHERE id = ?").run(step.id);
    expect(() =>
      repair(host, {
        entity: "step",
        entityId: step.id,
        action: "rebind",
        actor: "test",
        reason: "no trailer",
      }),
    ).toThrow(/no reachable Conductor-Step/);
  });
});
