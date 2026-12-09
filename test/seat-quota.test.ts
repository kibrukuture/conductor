import { describe, expect, test } from "bun:test";
import { admitPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { checkSeatQuota } from "#src/capabilities/runs/application/seat-quota.ts";
import { explainDispatch } from "#src/capabilities/runs/index.ts";
import { allocateSeat } from "#src/capabilities/sessions/index.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { loadConfig } from "#src/shared/config.ts";
import { DEFAULT_CONFIG } from "#src/shared/config-defaults.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { makeCtx } from "#test/helpers.ts";

const NOW = 1_700_000_000_000;

function seedSeat(options: { runStatus?: string; released?: boolean; cohort?: string } = {}) {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'ws', '/tmp/ws', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('s1', 'ws', 'opencode', 'rt-1', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, title, goal, status, created_at, updated_at) VALUES ('p1', 's1', 'p', 'g', 'active', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st1', 'p1', 1, 's1', 's1', 's1', '[]', '[]', 'running', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO seats (id, plan_id, session_id, cohort, status, runtime, runtime_session_id, created_at, updated_at, released_at)
     VALUES ('seat1', 'p1', 's1', ?, 'active', 'opencode', 'rt-1', ?, ?, ?)`,
  ).run(options.cohort ?? "core", NOW, NOW, options.released ? NOW : null);
  db.query(
    "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES ('r1', 'st1', 's1', 1, ?, ?, ?)",
  ).run(options.runStatus ?? "running", NOW, NOW);
  return db;
}

describe("checkSeatQuota", () => {
  test("counts a seat with a live run against both quotas", () => {
    const db = seedSeat();
    const workspace = checkSeatQuota({
      db,
      workspaceId: "ws",
      cohort: "core",
      maxActiveSeats: 1,
      cohortQuota: 2,
    });
    expect(workspace.ok).toBe(false);
    if (!workspace.ok) expect(workspace.reason).toContain("workspace seat quota 1/1");

    const cohort = checkSeatQuota({
      db,
      workspaceId: "ws",
      cohort: "core",
      maxActiveSeats: 2,
      cohortQuota: 1,
    });
    expect(cohort.ok).toBe(false);
    if (!cohort.ok) expect(cohort.reason).toContain("cohort core quota 1/1");

    const room = checkSeatQuota({
      db,
      workspaceId: "ws",
      cohort: "core",
      maxActiveSeats: 2,
      cohortQuota: 2,
    });
    expect(room).toEqual({ ok: true, workspaceSeats: 1, cohortSeats: 1 });
  });

  test("a seat without a live run or a released seat does not count", () => {
    const done = seedSeat({ runStatus: "succeeded" });
    expect(checkSeatQuota({ db: done, workspaceId: "ws", cohort: "core", maxActiveSeats: 1, cohortQuota: 1 }).ok).toBe(
      true,
    );

    const released = seedSeat({ released: true });
    expect(
      checkSeatQuota({ db: released, workspaceId: "ws", cohort: "core", maxActiveSeats: 1, cohortQuota: 1 }).ok,
    ).toBe(true);
  });

  test("another cohort does not spend this cohort's quota", () => {
    const db = seedSeat({ cohort: "other" });
    const verdict = checkSeatQuota({
      db,
      workspaceId: "ws",
      cohort: "core",
      maxActiveSeats: 2,
      cohortQuota: 1,
    });
    expect(verdict).toEqual({ ok: true, workspaceSeats: 1, cohortSeats: 0 });
  });
});

function configWithSeats(maxActiveSeats: number, cohortQuota: number): ConductorConfig {
  return {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, repoGateCommand: "true" },
    seats: { maxActiveSeats, cohortQuota },
  };
}

describe("dispatch under the seat quota", () => {
  test("a graph campaign is refused when the workspace has no live seat room", async () => {
    const ctx = makeCtx({ attach: true, config: configWithSeats(1, 5) });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    ctx.db.query("UPDATE campaigns SET mode = 'graph' WHERE id = ?").run(campaign.id);
    const makePlan = (key: string) =>
      ctx.conductor.createPlan({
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
        campaignId: campaign.id,
        contractKey: key,
        surfaces: [`src/${key}.ts`],
      });
    const first = makePlan("a");
    const second = makePlan("b");
    for (const plan of [first, second]) {
      await admitPlan(ctx.conductor, {
        campaignId: campaign.id,
        planId: plan.id,
        waveId: "w1",
        claims: [{ surface: `src/${plan.title}.ts`, kind: "path" }],
        now: ctx.clock.now(),
      });
    }
    const firstSeat = await allocateSeat(ctx.conductor, first.id);
    await allocateSeat(ctx.conductor, second.id);
    const firstStep = mustExist(getPlanSteps(ctx.db, first.id)[0], "step");
    ctx.db
      .query(
        "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES ('r1', ?, ?, 1, 'running', ?, ?)",
      )
      .run(firstStep.id, firstSeat.sessionId, ctx.clock.now(), ctx.clock.now());

    const secondStep = mustExist(getPlanSteps(ctx.db, second.id)[0], "step");
    const decision = await explainDispatch(
      {
        db: ctx.db,
        config: ctx.conductor.config,
        now: ctx.conductor.now,
        runtime: ctx.conductor.runtime,
        runtimes: ctx.conductor.runtimes,
        ownerId: ctx.conductor.ownerId ?? "daemon-a",
        workspaceRoot: ctx.root,
        health: ctx.conductor.health,
        isKilled: () => false,
      },
      secondStep,
    );

    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.gate).toBe("concurrency_limit");
    const plans = mustExist(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM plans WHERE status = 'active'").get()),
      "row",
    );
    expect(plans.n).toBe(2);
  });
});

describe("the config file", () => {
  test("carries the seat quota keys and keeps the serial budget keys", () => {
    const config = loadConfig("conductor.json");
    expect(config.seats).toEqual({ maxActiveSeats: 4, cohortQuota: 2 });
    expect(config.budgets.workspace?.maxConcurrent).toBe(2);
    expect(config.budgets.day?.maxConcurrent).toBe(2);
  });
});
