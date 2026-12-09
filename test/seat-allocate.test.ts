import { describe, expect, test } from "bun:test";
import { getPlan } from "#src/capabilities/plans/index.ts";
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

const NOW = 1_700_000_000_000;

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
