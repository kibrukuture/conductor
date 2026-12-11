import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getActiveLease } from "#src/capabilities/leases/index.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { claimOutbox, listTasks, recoverOutbox } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import type { NormalizedEvent } from "#src/runtime/integrations.ts";
import { FakeRuntime, type RuntimeCapabilities, type RuntimeEvent } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { projectDir, standInCompliantCheck } from "#test/helpers.ts";

const PROJECT_ROOT = projectDir();

class StreamingRuntime extends FakeRuntime {
  private queued: RuntimeEvent[] = [];

  override capabilities(): RuntimeCapabilities {
    return { ...super.capabilities(), streaming: true };
  }

  override async *subscribeEvents(): AsyncIterable<RuntimeEvent> {
    await Promise.resolve();
    while (this.queued.length > 0) yield mustExist(this.queued.shift(), "queued.shift()");
  }

  push(event: RuntimeEvent): void {
    this.queued.push(event);
  }
}

function event(id: string): NormalizedEvent {
  return {
    source: "linear",
    sourceEventId: `issue:${id}:t`,
    type: "integration_task_created",
    payload: {
      task: { source: "linear", sourceId: id, title: `task ${id}`, dedupeKey: `linear:issue:${id}:t` },
      raw: {},
    },
    receivedAt: 1,
  };
}

describe("chaos", () => {
  test("restart mid-run marks the run uncertain, then runtime evidence resolves it", async () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-chaos-"));
    const dbPath = join(mkdtempSync(join(tmpdir(), "conductor-state-db-")), "db.sqlite");
    const clock = new FixedClock(1_700_000_000_000);
    const runtime = new FakeRuntime({
      now: () => clock.now(),
      onPrompt: (_s, prompt) => {
        const key = /## Current step\n(\w+):/.exec(prompt)?.[1];
        if (key === "s1") writeFileSync(join(root, "a.txt"), "one");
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
      a.registerWorkspace({ name: "c", rootPath: root }),
      "a.registerWorkspace({ name:  c , rootPath: root })",
    );
    const session = a.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    a.attachSession(session.id, "t");
    const plan = a.createPlan({
      sessionId: session.id,
      title: "one",
      goal: "g",
      steps: [
        { key: "s1", title: "first", description: "d", acceptance: [{ kind: "file", path: "a.txt", contains: "one" }] },
      ],
    });
    const submitted = a.submitPlan(plan.id);
    await a.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "t");
    await a.tick();
    expect(mustExist(listRuns(dbA)[0], "listRuns(dbA)[0]").status).toBe("running");
    const runId = mustExist(listRuns(dbA)[0], "listRuns(dbA)[0]").id;
    dbA.close();

    const dbB = openDatabase(dbPath);
    const b = new Conductor({
      checkTarget: standInCompliantCheck,
      db: dbB,
      clock,
      runtime,
      ownerId: "daemon-b",
      workspaceRoot: root,
    });
    const report = await b.recover();
    expect(report.uncertainRuns).toBe(1);
    const uncertain = mustExist(
      listRuns(dbB).find((r) => r.id === runId),
      "listRuns(dbB).find((r) => r.id === runId)",
    );
    expect(uncertain.status).toBe("uncertain");

    for (let i = 0; i < 5 && getPlan(dbB, plan.id)?.status !== "done"; i++) await b.tick();
    expect(mustExist(getPlan(dbB, plan.id), "getPlan(dbB, plan.id)").status).toBe("done");
    expect(
      listRuns(dbB).filter(
        (r) => r.step_id === mustExist(getPlanSteps(dbB, plan.id)[0], "getPlanSteps(dbB, plan.id)[0]").id,
      ).length,
    ).toBe(1);
    dbB.close();
  });

  test("attach reclaims an expired lease without a recovery pass", async () => {
    await Promise.resolve();
    const root = mkdtempSync(join(tmpdir(), "conductor-lease2-"));
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_000);
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt", "ws");
    const a = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "a",
      workspaceRoot: root,
    });
    const workspace = mustExist(
      a.registerWorkspace({ name: "l", rootPath: root }),
      "a.registerWorkspace({ name:  l , rootPath: root })",
    );
    const session = a.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
    a.attachSession(session.id, "t");
    clock.advance(61_000);
    const b = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "b",
      workspaceRoot: root,
    });
    b.attachSession(session.id, "t");
    expect(mustExist(getActiveLease(db, session.id), "getActiveLease(db, session.id)").owner_id).toBe("b");
  });

  test("an expired lease is recovered and the old owner loses ownership", async () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-lease-"));
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_000);
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt", "ws");
    const a = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "a",
      workspaceRoot: root,
    });
    const workspace = mustExist(
      a.registerWorkspace({ name: "l", rootPath: root }),
      "a.registerWorkspace({ name:  l , rootPath: root })",
    );
    const session = a.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
    a.attachSession(session.id, "t");
    expect(mustExist(getActiveLease(db, session.id), "getActiveLease(db, session.id)").owner_id).toBe("a");
    clock.advance(61_000);
    const b = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "b",
      workspaceRoot: root,
    });
    const report = await b.recover();
    expect(report.expiredLeases).toBe(1);
    expect(getActiveLease(db, session.id)).toBeNull();
    b.attachSession(session.id, "t");
    expect(mustExist(getActiveLease(db, session.id), "getActiveLease(db, session.id)").owner_id).toBe("b");
  });

  test("a stale outbox lock is recovered and the event is processed once", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_000);
    const runtime = new FakeRuntime();
    runtime.addSession("rt", "ws");
    const conductor = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "a",
      workspaceRoot: PROJECT_ROOT,
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "o", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  o , rootPath:",
    );
    conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
    conductor.ingestIntegrationEvent(event("1"));
    const claimed = claimOutbox(db, { now: clock.now(), lockMs: 30_000 });
    expect(claimed).not.toBeNull();
    clock.advance(31_000);
    expect(recoverOutbox(db, clock.now())).toBe(1);
    await conductor.processOutbox();
    await conductor.processOutbox();
    expect(listTasks(db).length).toBe(1);
  });

  test("a duplicate event is processed once and creates one task", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_000);
    const runtime = new FakeRuntime();
    const conductor = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "a",
      workspaceRoot: PROJECT_ROOT,
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "d", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  d , rootPath:",
    );
    conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
    expect(conductor.ingestIntegrationEvent(event("dup"))).toBe(true);
    expect(conductor.ingestIntegrationEvent(event("dup"))).toBe(false);
    await conductor.processOutbox();
    await conductor.processOutbox();
    expect(listTasks(db).length).toBe(1);
  });

  test("a push event stream is consumed and drives the outbox without polling", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_000);
    const streaming = new StreamingRuntime({ now: () => clock.now() });
    streaming.addSession("rt", "ws");
    const conductor = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime: streaming,
      ownerId: "a",
      workspaceRoot: PROJECT_ROOT,
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "stream", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  stream , root",
    );
    conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
    const push = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime: streaming,
      ownerId: "a",
      workspaceRoot: PROJECT_ROOT,
    });

    streaming.push({
      source: "opencode",
      sourceEventId: "ev-stream-1",
      type: "session.idle",
      payload: { sessionId: "rt" },
      receivedAt: clock.now(),
    });
    push.startEventStream();
    await new Promise((resolve) => setTimeout(resolve, 50));
    push.stopEventStream();

    const stored = mustExistRow(
      rowOf<{
        type: string;
        status: string;
      }>(db.query("SELECT type, status FROM events WHERE source_event_id = 'ev-stream-1'").get()),
      "row",
    );
    expect(stored?.type).toBe("session_idle");
    expect(stored?.status).toBe("processed");
  });

  test("a queued run at restart is cancelled and its step returns to ready", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_000);
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt", "ws");
    const conductor = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "a",
      workspaceRoot: PROJECT_ROOT,
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "q", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  q , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
    conductor.attachSession(session.id, "t");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "q",
      goal: "g",
      steps: [{ key: "s", title: "s", description: "", acceptance: [] }],
    });
    conductor.submitPlan(plan.id);
    // A run row in queued state without a dispatched prompt.
    const step = mustExist(getPlanSteps(db, plan.id)[0], "getPlanSteps(db, plan.id)[0]");
    db.query(
      "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES ('r1', ?, ?, 1, 'queued', 0, 0)",
    ).run(step.id, session.id);
    db.query("UPDATE steps SET status = 'running', attempt_count = 1 WHERE id = ?").run(step.id);
    const report = await conductor.recover();
    expect(report.cancelledRuns).toBe(1);
    expect(mustExist(getPlanSteps(db, plan.id)[0], "getPlanSteps(db, plan.id)[0]").status).toBe("ready");
  });
});
