import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import type { SeatStatus } from "#src/capabilities/sessions/index.ts";
import {
  allocateSeat,
  bindSeatToPlan,
  createSeat,
  getActiveSeatForPlan,
  getSeat,
  getSession,
  listActiveSeats,
  releaseSeat,
} from "#src/capabilities/sessions/index.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { makeCtx } from "#test/helpers.ts";

// The file covers the allocation contract: one seat row, one session row, one
// lease and one worktree, with the parent untouched, and a failed launch that
// leaves no seat and no parent run.

const NOW = 1_700_000_000_000;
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
  const root = mkdtempSync(join(tmpdir(), "conductor-seat-"));
  createdRoots.push(root);
  git(root, "init", "-q", "-b", "master");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "README.md"), "A\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "A");
  return root;
}

function seed() {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'ws', '/tmp/ws', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('s1', 'ws', 'opencode', 'rt-1', ?, ?)",
  ).run(NOW, NOW);
  for (const planId of ["p1", "p2"]) {
    db.query(
      "INSERT INTO plans (id, session_id, title, goal, status, created_at, updated_at) VALUES (?, 's1', ?, 'g', 'draft', ?, ?)",
    ).run(planId, planId, NOW, NOW);
  }
  return db;
}

function seatInput(planId: string, status?: SeatStatus, now = NOW) {
  return {
    planId,
    sessionId: "s1",
    cohort: "core",
    runtime: "opencode",
    runtimeSessionId: `rt-${planId}`,
    branch: `conductor/${planId}`,
    baseCommit: "base-sha",
    now,
    ...(status === undefined ? {} : { status }),
  };
}

describe("the seat repository", () => {
  test("creates a reserved seat and reads it back", () => {
    const db = seed();
    const seat = createSeat(db, seatInput("p1"));

    expect(seat.status).toBe("reserved");
    expect(seat.planId).toBe("p1");
    expect(seat.sessionId).toBe("s1");
    expect(seat.cohort).toBe("core");
    expect(seat.branch).toBe("conductor/p1");
    expect(seat.baseCommit).toBe("base-sha");
    expect(seat.releasedAt).toBeNull();
    expect(getSeat(db, seat.id)).toEqual(seat);
    expect(getSeat(db, "missing")).toBeNull();
  });

  test("a plan has one live seat, and a release frees the slot", () => {
    const db = seed();
    const first = createSeat(db, seatInput("p1"));
    expect(getActiveSeatForPlan(db, "p1")?.id).toBe(first.id);
    expect(() => createSeat(db, seatInput("p1"))).toThrow();

    const released = releaseSeat(db, first.id, NOW + 1);
    expect(released.status).toBe("released");
    expect(released.releasedAt).toBe(NOW + 1);
    expect(getActiveSeatForPlan(db, "p1")).toBeNull();
    expect(releaseSeat(db, first.id, NOW + 2).releasedAt).toBe(NOW + 1);

    const second = createSeat(db, seatInput("p1", "reserved", NOW + 3));
    expect(second.id).not.toBe(first.id);
    expect(getActiveSeatForPlan(db, "p1")?.id).toBe(second.id);
  });

  test("binding a plan twice returns the one live seat", () => {
    const db = seed();
    const first = bindSeatToPlan(db, seatInput("p1"));
    const again = bindSeatToPlan(db, seatInput("p1", "reserved", NOW + 1));

    expect(again.id).toBe(first.id);
    const count = db.query("SELECT COUNT(*) AS n FROM seats WHERE plan_id = 'p1' AND released_at IS NULL").get();
    expect(count).toEqual({ n: 1 });
  });

  test("lists only live seats in the workspace, oldest first", () => {
    const db = seed();
    const first = createSeat(db, seatInput("p1"));
    const second = createSeat(db, seatInput("p2", "active", NOW + 1));
    releaseSeat(db, first.id, NOW + 2);

    expect(listActiveSeats(db, "ws").map((seat) => seat.id)).toEqual([second.id]);
  });
});

describe("allocating a seat", () => {
  test("creates a new session, a lease and an active seat", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "launch",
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
    const seat = await allocateSeat(ctx.conductor, plan.id);

    expect(seat.status).toBe("active");
    expect(seat.planId).toBe(plan.id);
    expect(seat.sessionId).not.toBe(ctx.sessionId);
    expect(seat.leaseId).not.toBeNull();

    const seatSession = mustExist(getSession(ctx.db, seat.sessionId), "row");
    expect(seatSession.attached_at).not.toBeNull();
    expect(seatSession.runtime_session_id).toBe(seat.runtimeSessionId);
    expect(seatSession.workspace_id).toBe(ctx.workspaceId);

    const lease = mustExist(
      rowOf<{ session_id: string }>(ctx.db.query("SELECT session_id FROM leases WHERE id = ?").get(seat.leaseId)),
      "row",
    );
    expect(lease.session_id).toBe(seat.sessionId);

    const again = await allocateSeat(ctx.conductor, plan.id);
    expect(again.id).toBe(seat.id);
    expect(listActiveSeats(ctx.db, ctx.workspaceId).map((entry) => entry.id)).toEqual([seat.id]);
    expect(mustExist(getPlan(ctx.db, plan.id), "row").session_id).toBe(ctx.sessionId);
  });
});

describe("the seat worktree", () => {
  test("is created on the plan branch and recorded on the seat and the run", async () => {
    const root = makeRepo();
    const ctx = makeCtx({ root, attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "worktree",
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
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "step");
    ctx.db
      .query(
        "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES ('run-1', ?, ?, 1, 'queued', ?, ?)",
      )
      .run(step.id, ctx.sessionId, ctx.clock.now(), ctx.clock.now());

    const seat = await allocateSeat(ctx.conductor, plan.id);

    const expected = join(root, ".conductor", "worktrees", plan.id, `seat-${seat.id}`);
    expect(seat.worktreePath).toBe(expected);
    expect(existsSync(expected)).toBe(true);
    expect(git(expected, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`conductor/${plan.id}`);

    const run = mustExist(
      rowOf<{ worktree_path: string; base_commit: string }>(
        ctx.db.query("SELECT worktree_path, base_commit FROM runs WHERE id = 'run-1'").get(),
      ),
      "row",
    );
    expect(run.worktree_path).toBe(expected);
    expect(run.base_commit).toBe(mustExist(seat.baseCommit, "base"));
  });
});

describe("a failed launch", () => {
  test("writes no seat and dispatches nothing on the parent", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "fails",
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
    ctx.runtime.createSession = () => Promise.reject(new Error("seat launch refused"));

    let caught: unknown;
    try {
      await allocateSeat(ctx.conductor, plan.id);
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toContain("seat launch refused");

    expect(getActiveSeatForPlan(ctx.db, plan.id)).toBeNull();
    const seats = mustExist(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM seats WHERE plan_id = ?").get(plan.id)),
      "row",
    );
    expect(seats.n).toBe(0);
    const parentRuns = mustExist(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM runs WHERE session_id = ?").get(ctx.sessionId)),
      "row",
    );
    expect(parentRuns.n).toBe(0);
    const sessions = mustExist(
      rowOf<{ n: number }>(
        ctx.db.query("SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?").get(ctx.workspaceId),
      ),
      "row",
    );
    expect(sessions.n).toBe(1);
    expect(mustExist(getPlan(ctx.db, plan.id), "row").session_id).toBe(ctx.sessionId);
  });
});

describe("the allocation contract", () => {
  test("one launch yields the seat, session, lease and worktree, and leaves the parent untouched", async () => {
    const root = makeRepo();
    const ctx = makeCtx({ root, attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "contract",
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

    const parentLeaseCount = () =>
      mustExist(
        rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM leases WHERE session_id = ?").get(ctx.sessionId)),
        "row",
      ).n;
    const parentLeasesBefore = parentLeaseCount();
    const seat = await allocateSeat(ctx.conductor, plan.id);

    expect(seat.status).toBe("active");
    expect(getSeat(ctx.db, seat.id)).toEqual(seat);
    expect(listActiveSeats(ctx.db, ctx.workspaceId).map((entry) => entry.id)).toEqual([seat.id]);

    const seatSession = mustExist(getSession(ctx.db, seat.sessionId), "row");
    expect(seatSession.id).not.toBe(ctx.sessionId);
    expect(seatSession.attached_at).not.toBeNull();

    const lease = mustExist(
      rowOf<{ session_id: string }>(ctx.db.query("SELECT session_id FROM leases WHERE id = ?").get(seat.leaseId)),
      "row",
    );
    expect(lease.session_id).toBe(seat.sessionId);
    expect(parentLeaseCount()).toBe(parentLeasesBefore);

    const worktree = mustExist(seat.worktreePath, "worktree");
    expect(existsSync(worktree)).toBe(true);
    expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`conductor/${plan.id}`);
    expect(mustExist(getPlan(ctx.db, plan.id), "row").session_id).toBe(ctx.sessionId);
  });
});
