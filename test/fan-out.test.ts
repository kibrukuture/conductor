import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countRunningRunsForWorkspace } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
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
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true, graphAdmission: true },
      budgets: { workspace: { maxConcurrent } },
    },
  });
  const records = ["rt-1", "rt-2", "rt-3"].map((id) => {
    const workspaceRoot = join(root, id);
    mkdirSync(workspaceRoot, { recursive: true });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: id, rootPath: workspaceRoot }),
      "conductor.registerWorkspace",
    );
    runtime.addSession(id, workspace.id);
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: id });
    conductor.attachSession(session.id, "tester");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: `plan ${id}`,
      goal: "g",
      steps: [{ key: "s", title: "step", description: "d", acceptance: [] }],
    });
    conductor.submitPlan(plan.id);
    return { workspace, session, plan };
  });
  return { db, conductor, records, prompted };
}

describe("fan-out across workspaces", () => {
  test("one tick dispatches three runs to three sessions", async () => {
    const ctx = setup(3);
    expect(await ctx.conductor.dispatchReadySteps()).toBe(3);
    for (const record of ctx.records) {
      expect(countRunningRunsForWorkspace(ctx.db, record.workspace.id)).toBe(1);
    }
    expect(new Set(ctx.prompted).size).toBe(3);
    const runs = rowsOf<{ session_id: string }>(
      ctx.db.query("SELECT session_id FROM runs WHERE status = 'running'").all(),
    );
    expect(new Set(runs.map((run) => run.session_id)).size).toBe(3);
  });

  test("a second plan in the same workspace is allowed when no surface is claimed", () => {
    const ctx = setup(2);
    const first = ctx.records[0];
    if (!first) throw new Error("no first record");
    const extra = ctx.conductor.createPlan({
      sessionId: first.session.id,
      title: "extra",
      goal: "g",
      steps: [{ key: "s", title: "step", description: "d", acceptance: [] }],
    });
    expect(() => ctx.conductor.submitPlan(extra.id)).not.toThrow();
    const active = mustExist(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM plans WHERE status = 'active'").get()),
      "row",
    ).n;
    expect(active).toBe(4);
  });
});
