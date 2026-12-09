import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitPlan, getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { explainDispatch, resolveTarget } from "#src/capabilities/runs/index.ts";
import { allocateSeat, bindSeatToPlan, getActiveSeatForPlan, getSession } from "#src/capabilities/sessions/index.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { mustExist, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

const createdRoots: string[] = [];

afterEach(() => {
  for (const root of createdRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(root: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-dispatch-"));
  createdRoots.push(root);
  git(root, "init", "-q", "-b", "master");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "README.md"), "A\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "A");
  return root;
}

// The file covers the four dispatch guarantees: each plan resolves its own
// seat session, a busy seat blocks only its own plan, the origin stays idle and
// two disjoint plans dispatch concurrently on two seats.

function makePlan(ctx: ReturnType<typeof makeCtx>, key: string) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: key,
    goal: key,
    steps: [
      {
        key: "s1",
        title: "s1",
        description: "s1",
        acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
      },
    ],
  });
}

function resolveFor(ctx: ReturnType<typeof makeCtx>, planId: string) {
  const plan = mustExist(getPlan(ctx.db, planId), "plan");
  const step = mustExist(getPlanSteps(ctx.db, planId)[0], "step");
  const session = mustExist(getSession(ctx.db, plan.session_id), "session");
  return resolveTarget(ctx.conductor, step, session);
}

describe("resolveTarget", () => {
  test("each plan resolves its own seat session, not the first attached session", async () => {
    const ctx = makeCtx({ attach: true });
    const first = makePlan(ctx, "a");
    const second = makePlan(ctx, "b");
    const firstSeat = await allocateSeat(ctx.conductor, first.id);
    const secondSeat = await allocateSeat(ctx.conductor, second.id);

    const firstTarget = resolveFor(ctx, first.id);
    const secondTarget = resolveFor(ctx, second.id);
    if ("error" in firstTarget) throw new Error(firstTarget.error);
    if ("error" in secondTarget) throw new Error(secondTarget.error);

    expect(firstTarget.target.id).toBe(firstSeat.sessionId);
    expect(secondTarget.target.id).toBe(secondSeat.sessionId);
    expect(firstTarget.target.id).not.toBe(secondTarget.target.id);
    expect(firstTarget.target.id).not.toBe(ctx.sessionId);
    expect(getActiveSeatForPlan(ctx.db, first.id)?.id).toBe(firstSeat.id);
  });

  test("a plan without a seat uses its own session", () => {
    const ctx = makeCtx({ attach: true });
    const plan = makePlan(ctx, "legacy");

    const target = resolveFor(ctx, plan.id);
    if ("error" in target) throw new Error(target.error);

    expect(target.target.id).toBe(plan.session_id);
  });

  test("a seat does not borrow a session for another runtime", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = makePlan(ctx, "runtime");
    await allocateSeat(ctx.conductor, plan.id);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "step");
    ctx.db.query("UPDATE steps SET runtime = 't3code' WHERE id = ?").run(step.id);
    const updated = mustExist(getPlanSteps(ctx.db, plan.id)[0], "step");
    const session = mustExist(getSession(ctx.db, plan.session_id), "session");

    const target = resolveTarget(
      {
        db: ctx.db,
        runtime: ctx.conductor.runtime,
        runtimes: { ...ctx.conductor.runtimes, t3code: new FakeRuntime({ id: "t3code" }) },
      },
      updated,
      session,
    );
    expect("error" in target && target.error).toContain("step requires t3code");
  });
});

function dispatchFacts(ctx: ReturnType<typeof makeCtx>) {
  return {
    db: ctx.db,
    config: ctx.conductor.config,
    now: ctx.conductor.now,
    runtime: ctx.conductor.runtime,
    runtimes: ctx.conductor.runtimes,
    ownerId: ctx.conductor.ownerId ?? "daemon-a",
    workspaceRoot: ctx.root,
    health: ctx.conductor.health,
    isKilled: () => false,
  };
}

async function activate(ctx: ReturnType<typeof makeCtx>, planId: string): Promise<void> {
  const submitted = ctx.conductor.submitPlan(planId);
  if (submitted.approval) await ctx.conductor.decide(submitted.approval.id, "approved", "tester");
}

describe("the busy gate", () => {
  test("a busy seat blocks only its own plan while the origin stays idle", async () => {
    const ctx = makeCtx({ attach: true });
    const first = makePlan(ctx, "a");
    const second = makePlan(ctx, "b");
    const firstSeat = await allocateSeat(ctx.conductor, first.id);
    await allocateSeat(ctx.conductor, second.id);
    await activate(ctx, first.id);
    await activate(ctx, second.id);
    ctx.runtime.setSessionStatus(firstSeat.runtimeSessionId, "busy");

    const facts = dispatchFacts(ctx);
    const firstStep = mustExist(getPlanSteps(ctx.db, first.id)[0], "step");
    const secondStep = mustExist(getPlanSteps(ctx.db, second.id)[0], "step");

    const blocked = await explainDispatch(facts, firstStep);
    const allowed = await explainDispatch(facts, secondStep);

    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.gate).toBe("thread_busy");
    expect(allowed.ok).toBe(true);

    const origin = mustExist(getSession(ctx.db, ctx.sessionId), "row");
    expect(origin.thread_busy_since).toBeNull();
    const originRuns = mustExist(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM runs WHERE session_id = ?").get(ctx.sessionId)),
      "row",
    );
    expect(originRuns.n).toBe(0);
  });
});

describe("the origin session", () => {
  test("keeps planning while the plan's work runs on its seat", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = makePlan(ctx, "origin");
    const seat = await allocateSeat(ctx.conductor, plan.id);
    await activate(ctx, plan.id);

    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);

    const runs = mustExist(
      rowOf<{ n: number }>(
        ctx.db
          .query("SELECT COUNT(*) AS n FROM runs WHERE session_id = ? AND status IN ('queued','running')")
          .get(seat.sessionId),
      ),
      "row",
    );
    expect(runs.n).toBe(1);
    const originRuns = mustExist(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM runs WHERE session_id = ?").get(ctx.sessionId)),
      "row",
    );
    expect(originRuns.n).toBe(0);

    const origin = mustExist(getSession(ctx.db, ctx.sessionId), "row");
    const originStatus = await ctx.runtime.getSession(origin.runtime_session_id);
    expect(originStatus.status).toBe("idle");

    const next = makePlan(ctx, "next");
    expect(next.session_id).toBe(ctx.sessionId);
  });
});

describe("two seats", () => {
  test("two plans with disjoint claims dispatch concurrently on two seats", async () => {
    const root = makeRepo();
    const ctx = makeCtx({ root, attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    const first = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "a",
      goal: "a",
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
        },
      ],
      campaignId: campaign.id,
      contractKey: "a",
      surfaces: ["src/a.ts"],
    });
    const second = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "b",
      goal: "b",
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
        },
      ],
      campaignId: campaign.id,
      contractKey: "b",
      surfaces: ["src/b.ts"],
    });

    await admitPlan(ctx.conductor, {
      campaignId: campaign.id,
      planId: first.id,
      waveId: "w1",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: ctx.clock.now(),
    });
    await admitPlan(ctx.conductor, {
      campaignId: campaign.id,
      planId: second.id,
      waveId: "w1",
      claims: [{ surface: "src/b.ts", kind: "path" }],
      now: ctx.clock.now(),
    });
    const firstSeat = await allocateSeat(ctx.conductor, first.id);
    const secondSeat = await allocateSeat(ctx.conductor, second.id);

    expect(firstSeat.worktreePath).not.toBeNull();
    expect(secondSeat.worktreePath).not.toBeNull();
    expect(firstSeat.worktreePath).not.toBe(secondSeat.worktreePath);
    expect(existsSync(mustExist(firstSeat.worktreePath, "first worktree"))).toBe(true);
    expect(existsSync(mustExist(secondSeat.worktreePath, "second worktree"))).toBe(true);

    expect(await ctx.conductor.dispatchReadySteps()).toBe(2);

    const runs = rowsOf<{ session_id: string; status: string }>(
      ctx.db.query("SELECT session_id, status FROM runs WHERE status IN ('queued','running')").all(),
    );
    expect(new Set(runs.map((run) => run.session_id))).toEqual(new Set([firstSeat.sessionId, secondSeat.sessionId]));
    const originRuns = mustExist(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM runs WHERE session_id = ?").get(ctx.sessionId)),
      "row",
    );
    expect(originRuns.n).toBe(0);
  });
});

describe("an unready seat", () => {
  test("a reserved seat does not fall back to the origin session", () => {
    const ctx = makeCtx({ attach: true });
    const plan = makePlan(ctx, "reserved");
    bindSeatToPlan(ctx.db, {
      planId: plan.id,
      sessionId: ctx.sessionId,
      cohort: "core",
      runtime: "opencode",
      runtimeSessionId: "rt-1",
      now: ctx.clock.now(),
    });

    const target = resolveFor(ctx, plan.id);
    expect("error" in target && target.error).toContain("refusing the origin session");
  });
});
