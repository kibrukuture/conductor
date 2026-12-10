import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { row, rows } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

function git(cwd: string, args: readonly string[]): void {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) throw new Error(outcome.stderr.toString());
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-seat-"));
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  return root;
}

function setup() {
  const config = {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true, graphAdmission: true, seatAllocation: true },
    tuning: { ...DEFAULT_CONFIG.tuning, dispatchBatch: 2 },
  };
  const ctx = makeCtx({ config, attach: true, root: repo() });
  const makePlan = (key: string) => {
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: `plan ${key}`,
      goal: "parallel",
      steps: [{ key, title: key, description: "write", acceptance: [] }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    if (submitted.approval) void ctx.conductor.decide(submitted.approval.id, "approved", "tester");
    return plan.id;
  };
  return { ctx, makePlan };
}

describe("one plan, one seat", () => {
  test("two active plans get two seats, two sessions, two worktrees and overlapping runs", async () => {
    const { ctx, makePlan } = setup();
    makePlan("a");
    makePlan("b");
    expect(await ctx.conductor.allocateSeats()).toBe(2);
    const seats = rows<{ plan_id: string; session_id: string; worktree_path: string }>(
      ctx.db.query("SELECT plan_id, session_id, worktree_path FROM seats WHERE released_at IS NULL").all(),
    );
    expect(seats.length).toBe(2);
    expect(new Set(seats.map((seat) => seat.session_id)).size).toBe(2);
    expect(new Set(seats.map((seat) => seat.worktree_path)).size).toBe(2);
    for (const seat of seats) {
      expect(existsSync(seat.worktree_path)).toBe(true);
      expect(seat.worktree_path).toContain(".conductor/worktrees");
    }
    expect(await ctx.conductor.dispatchReadySteps()).toBe(2);
    const runs = rows<{ session_id: string; started_at: number; status: string }>(
      ctx.db.query("SELECT session_id, started_at, status FROM runs ORDER BY started_at").all(),
    );
    expect(runs.length).toBe(2);
    expect(new Set(runs.map((run) => run.session_id)).size).toBe(2);
    expect(runs.every((run) => run.status === "running" || run.status === "queued")).toBe(true);
  });

  test("pausing a plan releases its seat and keeps the other one live", async () => {
    const { ctx, makePlan } = setup();
    const planA = makePlan("a");
    makePlan("b");
    await ctx.conductor.allocateSeats();
    expect(
      row<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM seats WHERE released_at IS NULL").get())?.n ?? 0,
    ).toBe(2);
    ctx.conductor.pausePlan(planA);
    expect(
      row<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM seats WHERE released_at IS NULL").get())?.n ?? 0,
    ).toBe(1);
    const seat = row<{ released_at: number | null }>(
      ctx.db.query("SELECT released_at FROM seats WHERE plan_id = ?").get(planA),
    );
    expect(seat?.released_at).not.toBeNull();
  });
});
