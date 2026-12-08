import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countRunningRunsForWorkspace } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

function setup(maxConcurrent: number) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-fanout-"));
  const prompted: string[] = [];
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (sessionId) => prompted.push(sessionId),
  });
  for (const id of ["rt-1", "rt-2", "rt-3"]) runtime.addSession(id, "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true },
      budgets: { workspace: { maxConcurrent } },
    },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "fan", rootPath: root }),
    "conductor.registerWorkspace({ name:  fan , rootPat",
  );
  const sessions = ["rt-1", "rt-2", "rt-3"].map((id) =>
    conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: id }),
  );
  for (const session of sessions) conductor.attachSession(session.id, "tester");
  const plans = sessions.map((session, i) =>
    conductor.createPlan({
      sessionId: session.id,
      title: `plan ${i}`,
      goal: "g",
      steps: [{ key: `s${i}`, title: `step ${i}`, description: "d", acceptance: [] }],
    }),
  );
  for (const plan of plans) conductor.submitPlan(plan.id);
  return { db, conductor, workspace, sessions, plans, prompted };
}

describe("fan-out across sessions", () => {
  test("with a cap of three, one tick dispatches three runs to three sessions", async () => {
    const ctx = setup(3);
    expect(await ctx.conductor.dispatchReadySteps()).toBe(3);
    expect(countRunningRunsForWorkspace(ctx.db, ctx.workspace.id)).toBe(3);
    expect(new Set(ctx.prompted).size).toBe(3);
    const runs = rowsOf<{ session_id: string }>(
      ctx.db.query("SELECT session_id FROM runs WHERE status = 'running'").all(),
    );
    expect(new Set(runs.map((r) => r.session_id)).size).toBe(3);
  });

  test("with a cap of two, only two dispatch, and the third follows once one finishes", async () => {
    const ctx = setup(2);
    expect(await ctx.conductor.dispatchReadySteps()).toBe(2);
    expect(countRunningRunsForWorkspace(ctx.db, ctx.workspace.id)).toBe(2);
    expect(ctx.prompted.length).toBe(2);
    expect(ctx.prompted).not.toContain("rt-3");

    // The two turns complete and verify, freeing capacity.
    await ctx.conductor.tick();
    const total = mustExistRow(rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM runs").get()), "row");
    expect(total.n).toBe(3);
    expect(ctx.prompted).toContain("rt-3");
  });
});
