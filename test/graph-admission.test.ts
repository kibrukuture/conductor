import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitPlan, reserveAdmissionClaims } from "#src/capabilities/plans/application/graph/graph-admission.ts";
import { reserveClaims } from "#src/capabilities/plans/application/graph/graph-store.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { errorOf, makeCtx } from "#test/helpers.ts";

const NOW = 1_700_000_000_000;

// The file covers the five admission guarantees: a claim reservation and its
// conflict, activation through the existing path, a base refresh, the wave
// replay and the stale-base refusal. Every git case runs against a real repo.
const createdRoots: string[] = [];

afterEach(() => {
  for (const root of createdRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function seed(db: ReturnType<typeof openDatabase>): void {
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    "ws",
    "ws",
    "/tmp/ws",
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("s1", "ws", "opencode", "rt-1", NOW, NOW);
  db.query(
    "INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("c1", "ws", "s1", "goal", "active", 10, NOW, NOW, NOW);
  for (const planId of ["a", "b"]) {
    db.query(
      "INSERT INTO plans (id, session_id, campaign_id, title, goal, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(planId, "s1", "c1", planId, planId, "draft", NOW, NOW);
  }
}

describe("reserveAdmissionClaims", () => {
  test("reserves a free surface before activation", () => {
    const db = openDatabase(":memory:");
    seed(db);
    const result = reserveAdmissionClaims(db, {
      campaignId: "c1",
      planId: "a",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW,
    });
    expect(result.reserved.length).toBe(1);
    expect(result.conflicts).toEqual([]);
  });

  test("a held surface refuses the admission and names the holder", () => {
    const db = openDatabase(":memory:");
    seed(db);
    reserveClaims(db, {
      campaignId: "c1",
      planId: "a",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW,
    });

    let caught: unknown;
    try {
      reserveAdmissionClaims(db, {
        campaignId: "c1",
        planId: "b",
        claims: [{ surface: "src/a.ts", kind: "path" }],
        now: NOW,
      });
    } catch (error) {
      caught = error;
    }
    const error = errorOf(caught);
    expect(error.code).toBe("conflict");
    expect(JSON.stringify(error.details)).toContain('"holderPlanId":"a"');
    const active = mustExist(
      rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM plan_claims WHERE released_at IS NULL").get()),
      "row",
    );
    expect(active.n).toBe(1);
  });
});

function countOf(ctx: ReturnType<typeof makeCtx>, sql: string, ...values: string[]): number {
  return mustExist(rowOf<{ n: number }>(ctx.db.query(sql).get(...values)), "row").n;
}

describe("admitPlan", () => {
  test("uses the existing submit and activate path", async () => {
    const ctx = makeCtx({ attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "p",
      goal: "g",
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
        },
      ],
      campaignId: campaign.id,
      contractKey: "p",
      surfaces: ["src/p.ts"],
    });

    const result = await admitPlan(ctx.conductor, {
      campaignId: campaign.id,
      planId: plan.id,
      waveId: "w1",
      claims: [{ surface: "src/p.ts", kind: "path" }],
      now: ctx.clock.now(),
    });
    expect(result.plan.status).toBe("active");
    expect(result.reservation.reserved.length).toBe(1);
  });
});

function git(root: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-admission-"));
  createdRoots.push(root);
  git(root, "init", "-q", "-b", "master");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "README.md"), "A\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "A");
  return root;
}

function startRepoPlan() {
  const root = makeRepo();
  const ctx = makeCtx({ root, attach: true });
  const campaign = ctx.conductor.startCampaign({
    workspaceId: ctx.workspaceId,
    sessionId: ctx.sessionId,
    goal: "g",
    maxPlans: 10,
  });
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "p",
    goal: "g",
    steps: [
      {
        key: "s1",
        title: "s1",
        description: "s1",
        acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
      },
    ],
    campaignId: campaign.id,
    contractKey: "p",
    surfaces: ["src/p.ts"],
  });
  return { root, ctx, campaign, plan };
}

describe("admission base", () => {
  test("refreshes a stale draft branch to the dependency merge", async () => {
    const { root, ctx, campaign, plan } = startRepoPlan();
    writeFileSync(join(root, "README.md"), "B\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "B");
    const mergeCommit = git(root, "rev-parse", "master");

    const result = await admitPlan(ctx.conductor, {
      campaignId: campaign.id,
      planId: plan.id,
      waveId: "w1",
      claims: [{ surface: "src/p.ts", kind: "path" }],
      now: ctx.clock.now(),
    });
    expect(result.plan.status).toBe("active");
    expect(result.plan.base_commit).toBe(mergeCommit);
    expect(git(root, "rev-parse", `conductor/${plan.id}`)).toBe(mergeCommit);
  });

  test("refuses a branch that already has commits and releases the claims", async () => {
    const { root, ctx, campaign, plan } = startRepoPlan();
    const branch = `conductor/${plan.id}`;
    git(root, "checkout", branch);
    writeFileSync(join(root, "work.txt"), "work\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "work");
    git(root, "checkout", "master");
    writeFileSync(join(root, "README.md"), "B\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "B");

    let caught: unknown;
    try {
      await admitPlan(ctx.conductor, {
        campaignId: campaign.id,
        planId: plan.id,
        waveId: "w1",
        claims: [{ surface: "src/p.ts", kind: "path" }],
        now: ctx.clock.now(),
      });
    } catch (error) {
      caught = error;
    }
    expect(errorOf(caught).code).toBe("policy_denied");
    const active = mustExist(
      rowOf<{ n: number }>(
        ctx.db.query("SELECT COUNT(*) AS n FROM plan_claims WHERE plan_id = ? AND released_at IS NULL").get(plan.id),
      ),
      "row",
    );
    expect(active.n).toBe(0);
    expect(mustExist(getPlan(ctx.db, plan.id), "row").status).toBe("draft");
  });
});

describe("admission wave", () => {
  test("a replay of the same wave neither activates nor claims again", async () => {
    const ctx = makeCtx({ attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "p",
      goal: "g",
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
        },
      ],
      campaignId: campaign.id,
      contractKey: "p",
      surfaces: ["src/p.ts"],
    });
    const input = {
      campaignId: campaign.id,
      planId: plan.id,
      waveId: "w1",
      claims: [{ surface: "src/p.ts", kind: "path" as const }],
      now: ctx.clock.now(),
    };

    const first = await admitPlan(ctx.conductor, input);
    expect(first.plan.status).toBe("active");
    const admissionCount = countOf(ctx, "SELECT COUNT(*) AS n FROM plan_admissions WHERE plan_id = ?", plan.id);
    const claimCount = countOf(
      ctx,
      "SELECT COUNT(*) AS n FROM plan_claims WHERE plan_id = ? AND released_at IS NULL",
      plan.id,
    );
    const activationCount = countOf(
      ctx,
      "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plan.activated' AND entity_id = ?",
      plan.id,
    );
    const planCount = countOf(ctx, "SELECT plan_count AS n FROM campaigns WHERE id = ?", campaign.id);

    const replay = await admitPlan(ctx.conductor, input);
    expect(replay.plan.status).toBe("active");
    expect(replay.approval).toBeNull();
    expect(replay.reservation.reserved.length).toBe(1);
    expect(replay.reservation.conflicts).toEqual([]);

    expect(countOf(ctx, "SELECT COUNT(*) AS n FROM plan_admissions WHERE plan_id = ?", plan.id)).toBe(admissionCount);
    expect(claimCount).toBe(1);
    expect(
      countOf(ctx, "SELECT COUNT(*) AS n FROM plan_claims WHERE plan_id = ? AND released_at IS NULL", plan.id),
    ).toBe(claimCount);
    expect(
      countOf(ctx, "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plan.activated' AND entity_id = ?", plan.id),
    ).toBe(activationCount);
    expect(activationCount).toBe(1);
    expect(countOf(ctx, "SELECT plan_count AS n FROM campaigns WHERE id = ?", campaign.id)).toBe(planCount);

    const otherWave = await admitPlan(ctx.conductor, { ...input, waveId: "w2" });
    expect(otherWave.plan.status).toBe("active");
    expect(countOf(ctx, "SELECT plan_count AS n FROM campaigns WHERE id = ?", campaign.id)).toBe(planCount);
    expect(
      countOf(ctx, "SELECT COUNT(*) AS n FROM plan_claims WHERE plan_id = ? AND released_at IS NULL", plan.id),
    ).toBe(1);
  });
});
