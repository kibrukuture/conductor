import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { listTasks } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import type { NormalizedEvent } from "#src/runtime/integrations.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { standInCompliantCheck, THREE_STEPS } from "#test/helpers.ts";

test("end to end: repair, duplicate event, restart mid-plan, done", async () => {
  const root = mkdtempSync(join(tmpdir(), "conductor-e2e-"));
  const dbPath = join(mkdtempSync(join(tmpdir(), "conductor-state-db-")), "conductor.db");
  const clock = new FixedClock(1_700_000_000_000);
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_sessionId, prompt) => {
      const key = /## Current step\n(\w+):/.exec(prompt)?.[1];
      const repairing = /## Previous attempt\n(?!\(none\))/.test(prompt);
      if (key === "s1") writeFileSync(join(root, "a.txt"), "one");
      if (key === "s2") writeFileSync(join(root, "b.txt"), repairing ? "good" : "bad");
      if (key === "s3") writeFileSync(join(root, "c.txt"), "three");
    },
  });
  runtime.addSession("rt-1", "ws");

  const dbA = openDatabase(dbPath);
  const a = new Conductor({
    checkTarget: standInCompliantCheck,
    db: dbA,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
  });
  const workspace = mustExist(
    a.registerWorkspace({ name: "e2e", rootPath: root }),
    "a.registerWorkspace({ name:  e2e , rootPath: root",
  );
  const session = a.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  a.attachSession(session.id, "tester");

  const plan = a.createPlan({
    sessionId: session.id,
    title: "three steps",
    goal: "Create the three files.",
    steps: THREE_STEPS,
  });
  const submitted = a.submitPlan(plan.id);
  await a.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");

  // Run until step one is done and step two is in flight.
  for (let i = 0; i < 20; i++) {
    const s2 = mustExist(
      getPlanSteps(dbA, plan.id).find((s) => s.key === "s2"),
      "getPlanSteps(dbA, plan.id).find((s) => s.key ===",
    );
    if (s2.status === "running") break;
    await a.tick();
  }
  expect(
    mustExist(
      getPlanSteps(dbA, plan.id).find((s) => s.key === "s2"),
      "getPlanSteps(dbA, plan.id).find((s) => s.key ===",
    ).status,
  ).toBe("running");

  // A duplicate Linear delivery arrives while the plan is in flight.
  const linear: NormalizedEvent = {
    source: "linear",
    sourceEventId: "issue:ABC-9:2026-01-01",
    type: "integration_task_created",
    payload: {
      task: { source: "linear", sourceId: "ABC-9", title: "ABC-9: fix it", dedupeKey: "linear:issue:ABC-9:2026-01-01" },
      raw: {},
    },
    receivedAt: clock.now(),
  };
  expect(a.ingestIntegrationEvent(linear)).toBe(true);
  expect(a.ingestIntegrationEvent(linear)).toBe(false);
  await a.processOutbox();
  expect(listTasks(dbA).length).toBe(1);

  // Kill and restart the daemon while step two is running. The old lease has
  // to expire before another daemon may drive the session.
  dbA.close();
  clock.advance(61_000);
  const dbB = openDatabase(dbPath);
  const b = new Conductor({
    checkTarget: standInCompliantCheck,
    db: dbB,
    clock,
    runtime,
    ownerId: "daemon-b",
    workspaceRoot: root,
  });
  const recovery = await b.recover();
  expect(recovery.uncertainRuns).toBe(1);

  for (let i = 0; i < 40 && getPlan(dbB, plan.id)?.status !== "done"; i++) {
    await b.tick();
  }

  expect(mustExist(getPlan(dbB, plan.id), "getPlan(dbB, plan.id)").status).toBe("done");
  const steps = getPlanSteps(dbB, plan.id);
  expect(steps.every((s) => s.status === "done")).toBe(true);
  expect(
    mustExist(
      steps.find((s) => s.key === "s2"),
      "steps.find((s) => s.key ===  s2 )",
    ).attempt_count,
  ).toBe(2);
  expect(listTasks(dbB).length).toBe(1);
  dbB.close();
});
