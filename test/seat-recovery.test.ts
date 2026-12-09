import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitPlan, getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import {
  allocateSeat,
  getSeat,
  getSession,
  recoverSeat,
  SEAT_RESTART_LIMIT,
  SEAT_RESTART_WINDOW_MS,
} from "#src/capabilities/sessions/index.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

// The file covers the recovery contract: a live seat reattaches, a dead thread
// gets a new seat on the same worktree, restarts are bounded, quarantine blocks
// the plan instead of cancelling it, and the claims stay until an owner acts.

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
  const root = mkdtempSync(join(tmpdir(), "conductor-recovery-"));
  createdRoots.push(root);
  git(root, "init", "-q", "-b", "master");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "README.md"), "A\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "A");
  return root;
}

function setup() {
  const root = makeRepo();
  const ctx = makeCtx({ root, attach: true });
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "recover",
    goal: "goal",
    steps: [
      {
        key: "s1",
        title: "s1",
        description: "s1",
        acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
      },
    ],
  });
  return { ctx, plan, root };
}

describe("seat recovery", () => {
  test("a live thread is reattached in place", async () => {
    const { ctx, plan } = setup();
    const seat = await allocateSeat(ctx.conductor, plan.id);
    const sessionsBefore = mustExist(
      ctx.db.query("SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?").get(ctx.workspaceId),
      "row",
    );
    const runtimeSessionBefore = mustExist(getSession(ctx.db, seat.sessionId), "row").runtime_session_id;

    const result = await recoverSeat(ctx.conductor, seat.id);

    expect(result?.action).toBe("reattached");
    expect(result?.seat.id).toBe(seat.id);
    expect(mustExist(getSession(ctx.db, seat.sessionId), "row").runtime_session_id).toBe(runtimeSessionBefore);
    const sessionsAfter = mustExist(
      ctx.db.query("SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?").get(ctx.workspaceId),
      "row",
    );
    expect(sessionsAfter).toEqual(sessionsBefore);
  });

  test("a dead thread gets a new seat on the same worktree, never the parent", async () => {
    const { ctx, plan } = setup();
    const seat = await allocateSeat(ctx.conductor, plan.id);
    expect(seat.worktreePath).not.toBeNull();
    ctx.runtime.deleteSession(seat.runtimeSessionId);

    const result = await recoverSeat(ctx.conductor, seat.id);

    expect(result?.action).toBe("reallocated");
    const replacement = mustExist(result?.seat, "replacement");
    expect(replacement.id).not.toBe(seat.id);
    expect(replacement.status).toBe("active");
    expect(replacement.planId).toBe(plan.id);
    expect(replacement.sessionId).not.toBe(seat.sessionId);
    expect(replacement.sessionId).not.toBe(plan.session_id);
    expect(replacement.worktreePath).toBe(seat.worktreePath);
    expect(replacement.runtimeSessionId).not.toBe(seat.runtimeSessionId);

    expect(getSeat(ctx.db, seat.id)?.releasedAt).not.toBeNull();
    expect(mustExist(getSession(ctx.db, seat.sessionId), "row").detached_at).not.toBeNull();
    expect(mustExist(getSession(ctx.db, replacement.sessionId), "row").attached_at).not.toBeNull();
    await ctx.runtime.getSession(replacement.runtimeSessionId);
    expect(mustExist(getSession(ctx.db, plan.session_id), "row").id).toBe(ctx.sessionId);
  });
});

describe("restart intensity", () => {
  test("the fourth restart in the window quarantines the seat", async () => {
    const { ctx, plan } = setup();
    let seat = await allocateSeat(ctx.conductor, plan.id);
    for (let attempt = 0; attempt < SEAT_RESTART_LIMIT; attempt++) {
      ctx.runtime.deleteSession(seat.runtimeSessionId);
      const result = await recoverSeat(ctx.conductor, seat.id);
      expect(result?.action).toBe("reallocated");
      seat = mustExist(result?.seat, "seat");
    }

    ctx.runtime.deleteSession(seat.runtimeSessionId);
    const result = await recoverSeat(ctx.conductor, seat.id);

    expect(result?.action).toBe("quarantined");
    expect(result?.seat.status).toBe("quarantined");
    expect(result?.seat.releasedAt).toBeNull();
    const quarantined = mustExist(
      rowOf<{ n: number }>(
        ctx.db
          .query(
            "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'seat.quarantined' AND json_extract(after_json, '$.planId') = ?",
          )
          .get(plan.id),
      ),
      "row",
    );
    expect(quarantined.n).toBe(1);
  });

  test("restarts older than the window do not count", async () => {
    const { ctx, plan } = setup();
    const seat = await allocateSeat(ctx.conductor, plan.id);
    const old = ctx.clock.now() - SEAT_RESTART_WINDOW_MS - 1;
    for (let index = 0; index < SEAT_RESTART_LIMIT; index++) {
      ctx.db
        .query(
          `INSERT INTO audit_log (id, actor, action, entity_type, entity_id, after_json, at, created_at, updated_at)
           VALUES (?, 'system', 'seat.reallocated', 'seat', ?, ?, ?, ?, ?)`,
        )
        .run(`old-${index}`, `old-seat-${index}`, JSON.stringify({ planId: plan.id }), old, old, old);
    }
    ctx.runtime.deleteSession(seat.runtimeSessionId);

    const result = await recoverSeat(ctx.conductor, seat.id);
    expect(result?.action).toBe("reallocated");
  });
});

describe("quarantine", () => {
  test("blocks the plan and keeps its claims", async () => {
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
      title: "quarantine",
      goal: "goal",
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
        },
      ],
      campaignId: campaign.id,
      contractKey: "quarantine",
      surfaces: ["src/quarantine.ts"],
    });
    await admitPlan(ctx.conductor, {
      campaignId: campaign.id,
      planId: plan.id,
      waveId: "w1",
      claims: [{ surface: "src/quarantine.ts", kind: "path" }],
      now: ctx.clock.now(),
    });

    let seat = await allocateSeat(ctx.conductor, plan.id);
    for (let attempt = 0; attempt < SEAT_RESTART_LIMIT; attempt++) {
      ctx.runtime.deleteSession(seat.runtimeSessionId);
      const result = await recoverSeat(ctx.conductor, seat.id);
      seat = mustExist(result?.seat, "seat");
    }
    ctx.runtime.deleteSession(seat.runtimeSessionId);
    const quarantined = await recoverSeat(ctx.conductor, seat.id);

    expect(quarantined?.action).toBe("quarantined");
    expect(mustExist(getPlan(ctx.db, plan.id), "plan").status).toBe("blocked");
    expect(mustExist(getPlan(ctx.db, plan.id), "plan").status).not.toBe("cancelled");
    const claims = mustExist(
      rowOf<{ n: number }>(
        ctx.db.query("SELECT COUNT(*) AS n FROM plan_claims WHERE plan_id = ? AND released_at IS NULL").get(plan.id),
      ),
      "row",
    );
    expect(claims.n).toBe(1);
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "step").status).toBe("blocked");

    const quarantineResult = mustExist(quarantined, "quarantined");
    const again = await recoverSeat(ctx.conductor, quarantineResult.seat.id);
    expect(again?.action).toBe("quarantined");
    const quarantineAudits = mustExist(
      rowOf<{ n: number }>(
        ctx.db
          .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'seat.quarantined' AND entity_id = ?")
          .get(quarantineResult.seat.id),
      ),
      "row",
    );
    expect(quarantineAudits.n).toBe(1);
    const claimsAfter = mustExist(
      rowOf<{ n: number }>(
        ctx.db.query("SELECT COUNT(*) AS n FROM plan_claims WHERE plan_id = ? AND released_at IS NULL").get(plan.id),
      ),
      "row",
    );
    expect(claimsAfter.n).toBe(1);
  });
});
