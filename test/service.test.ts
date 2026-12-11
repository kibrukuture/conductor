import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listApprovals } from "#src/capabilities/approvals/index.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { getSession } from "#src/capabilities/sessions/index.ts";
import { listTasks } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import type { NormalizedEvent } from "#src/runtime/integrations.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { type Database, openDatabase } from "#src/shared/db.ts";
import { jsonRecord, messageOf, rejectionOf, standInCompliantCheck, textIn } from "#test/helpers.ts";

interface Ctx {
  db: Database;
  clock: FixedClock;
  runtime: FakeRuntime;
  conductor: Conductor;
  root: string;
  workspaceId: string;
  sessionId: string;
}

function setup(): Ctx {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-test-"));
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
  const conductor = new Conductor({
    checkTarget: standInCompliantCheck,
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "test", rootPath: root }),
    "conductor.registerWorkspace({ name:  test , rootPa",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  return { db, clock, runtime, conductor, root, workspaceId: workspace.id, sessionId: session.id };
}

describe("service flows", () => {
  let ctx: Ctx;
  beforeEach(() => {
    ctx = setup();
  });

  /** Drive ticks until the plan's step settles; a fixed tick count races the runtime. */
  async function settleStep(planId: string): Promise<{ status: string; attempt_count: number }> {
    const read = () =>
      mustExistRow(
        rowOf<{ status: string; attempt_count: number }>(
          ctx.conductor.db.query("SELECT status, attempt_count FROM steps WHERE plan_id = ?").get(planId),
        ),
        "row",
      );
    let step = read();
    for (
      let tick = 0;
      tick < 20 && ["pending", "ready", "running", "verifying", "repairing"].includes(step.status);
      tick++
    ) {
      await ctx.conductor.tick();
      step = read();
    }
    return step;
  }

  test("an ephemeral request never attaches", () => {
    const result = ctx.conductor.requestAttachment(ctx.sessionId, "What does the lease table do?");
    expect(result.classification.decision).toBe("ephemeral");
    expect(result.approval).toBeUndefined();
    expect(mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)").attached_at).toBeNull();
  });

  test("a plan-based request asks once, then attaches on approval", async () => {
    const result = ctx.conductor.requestAttachment(ctx.sessionId, "Build a REST API with auth, tests, and docs");
    expect(result.classification.decision).toBe("ask");
    expect(result.approval).toBeDefined();
    expect(mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)").attached_at).toBeNull();

    await ctx.conductor.decide(mustExist(result.approval, "result.approval").id, "approved", "tester");
    expect(
      mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)").attached_at,
    ).not.toBeNull();
    expect(
      mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)").classification_decision,
    ).toBe("attached");
  });

  test("a declined request is remembered and never attaches", async () => {
    const result = ctx.conductor.requestAttachment(ctx.sessionId, "Build a REST API with auth, tests, and docs");
    await ctx.conductor.decide(mustExist(result.approval, "result.approval").id, "denied", "tester", "not now");
    const session = mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)");
    expect(session.classification_decision).toBe("declined");
    expect(session.attached_at).toBeNull();
  });

  test("a second daemon cannot attach to a leased session", () => {
    ctx.conductor.attachSession(ctx.sessionId, "tester");
    const other = new Conductor({
      checkTarget: standInCompliantCheck,
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.runtime,
      ownerId: "daemon-b",
      workspaceRoot: ctx.root,
    });
    expect(() => other.attachSession(ctx.sessionId, "tester")).toThrow();
  });

  test("a failure in untouched files repairs to the cap before blocking", async () => {
    const root = ctx.root;
    Bun.spawnSync(["git", "init", "-q", "-b", "master"], { cwd: root });
    Bun.spawnSync(["git", "-C", root, "config", "user.email", "conductor@local"]);
    Bun.spawnSync(["git", "-C", root, "config", "user.name", "Conductor"]);
    writeFileSync(join(root, "base.txt"), "base\n");
    Bun.spawnSync(["git", "-C", root, "add", "."]);
    Bun.spawnSync(["git", "-C", root, "commit", "-q", "-m", "base"]);
    writeFileSync(join(root, "mine.ts"), "export const x = 1;\n");
    // Attribution takes a changed set. Inject it here so the test exercises
    // the block-on-foreign-file contract, not a live git status under load.
    // The git reader is covered by the fs tests.
    Object.defineProperty(ctx.conductor, "changedFiles", { value: () => ["mine.ts"] });
    ctx.conductor.attachSession(ctx.sessionId, "tester");
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "unrelated failure",
      goal: "g",
      steps: [
        {
          key: "s1",
          title: "one",
          description: "d",
          acceptance: [{ kind: "command", command: "echo 'src/foreign/Other.ts:12: error TS1' >&2; exit 2" }],
          maxAttempts: 3,
        },
      ],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await settleStep(plan.id);
    const step = mustExist(
      rowOf<{
        id: string;
        status: string;
        attempt_count: number;
        dispatch_blocked_json: string | null;
      }>(
        ctx.db
          .query("SELECT id, status, attempt_count, dispatch_blocked_json FROM steps WHERE plan_id = ?")
          .get(plan.id),
      ),
      "step",
    );
    expect(step.status).toBe("blocked");
    // Base max_attempts is 3, escalation adds one, then the ladder stops.
    expect(step.attempt_count).toBe(4);
    expect(step.dispatch_blocked_json).toContain("unrelated_failure");
    const blocked = rowsOf<{ action: string }>(
      ctx.db.query("SELECT action FROM audit_log WHERE action = 'step.blocked' AND entity_id = ?").all(step.id),
    );
    expect(blocked.length).toBe(1);
  });

  test("nothing is dispatched while the runtime session is busy", async () => {
    ctx.conductor.attachSession(ctx.sessionId, "tester");
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "busy",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    ctx.runtime.setSessionStatus("rt-1", "busy");
    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
    expect(listRuns(ctx.db).length).toBe(0);
    ctx.runtime.setSessionStatus("rt-1", "idle");
    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
    expect(listRuns(ctx.db).length).toBe(1);
  });

  test("a three-step plan runs to done, repairing step two once", async () => {
    ctx.conductor.attachSession(ctx.sessionId, "tester");
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "build three files",
      goal: "Create the three files with the expected content.",
      steps: [
        {
          key: "s1",
          title: "first",
          description: "write a.txt",
          acceptance: [{ kind: "file", path: "a.txt", contains: "one" }],
        },
        {
          key: "s2",
          title: "second",
          description: "write b.txt",
          dependsOn: ["s1"],
          acceptance: [{ kind: "file", path: "b.txt", contains: "good" }],
        },
        {
          key: "s3",
          title: "third",
          description: "write c.txt",
          dependsOn: ["s2"],
          acceptance: [{ kind: "file", path: "c.txt", contains: "three" }],
        },
      ],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    expect(submitted.approval).not.toBeNull();
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");

    for (let i = 0; i < 30 && getPlan(ctx.db, plan.id)?.status !== "done"; i++) {
      await ctx.conductor.tick();
    }

    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
    const steps = getPlanSteps(ctx.db, plan.id);
    expect(steps.every((s) => s.status === "done")).toBe(true);
    const s2 = mustExist(
      steps.find((s) => s.key === "s2"),
      "steps.find((s) => s.key ===  s2 )",
    );
    expect(s2.attempt_count).toBe(2);
    expect(listRuns(ctx.db).filter((r) => r.step_id === s2.id).length).toBe(2);
  });

  test("a duplicate integration event creates one task", async () => {
    const event: NormalizedEvent = {
      source: "linear",
      sourceEventId: "issue:ABC-1:2026-01-01T00:00:00Z",
      type: "integration_task_created",
      payload: {
        task: {
          source: "linear",
          sourceId: "ABC-1",
          title: "ABC-1: Fix the thing",
          dedupeKey: "linear:issue:ABC-1:2026-01-01T00:00:00Z",
        },
        raw: {},
      },
      receivedAt: ctx.clock.now(),
    };
    expect(ctx.conductor.ingestIntegrationEvent(event)).toBe(true);
    expect(ctx.conductor.ingestIntegrationEvent(event)).toBe(false);
    await ctx.conductor.processOutbox();
    expect(listTasks(ctx.db).length).toBe(1);
  });

  test("permission requests are decided by risk, not by hand", async () => {
    class RecordingRuntime extends FakeRuntime {
      replies: { requestId: string; decision: string }[] = [];
      override async replyPermission(_sessionId: string, requestId: string, decision: string): Promise<void> {
        await Promise.resolve();
        this.replies.push({ requestId, decision });
      }
    }
    const runtime = new RecordingRuntime({ now: () => ctx.clock.now() });
    runtime.addSession("rt-1", "ws");
    const conductor = new Conductor({
      checkTarget: standInCompliantCheck,
      db: ctx.db,
      clock: ctx.clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: ctx.root,
    });

    const events = [
      { id: "ev-safe", requestId: "req-safe", tool: "bash", command: "bun test" },
      { id: "ev-danger", requestId: "req-danger", tool: "bash", command: "git push origin main" },
      { id: "ev-merge", requestId: "req-merge", tool: "bash", command: "gh pr merge 12" },
    ];
    for (const event of events) {
      conductor.ingestRuntimeEvent({
        source: "opencode",
        sourceEventId: event.id,
        type: "permission_requested",
        payload: { sessionId: "rt-1", requestId: event.requestId, tool: event.tool, command: event.command },
        receivedAt: ctx.clock.now(),
      });
    }
    await conductor.processOutbox();
    const decided = await conductor.autoDecideApprovals();
    expect(decided).toBe(2);
    expect(runtime.replies).toEqual([
      { requestId: "req-safe", decision: "once" },
      { requestId: "req-danger", decision: "reject" },
    ]);
    const pending = listApprovals(ctx.db, "pending");
    expect(pending.length).toBe(1);
    expect(textIn(jsonRecord(mustExist(pending[0], "pending[0]").payload_json), "requestId")).toBe("req-merge");
  });

  test("cancelling a plan cancels its pending approvals", async () => {
    ctx.conductor.attachSession(ctx.sessionId, "tester");
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "cancel me",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    expect(listApprovals(ctx.db, "pending").length).toBe(1);
    ctx.conductor.cancelPlan(plan.id, "superseded");
    expect(listApprovals(ctx.db, "pending").length).toBe(0);
    const failure = await rejectionOf(
      ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "late"),
    );
    expect(messageOf(failure).length).toBeGreaterThan(0);
  });

  test("approval expiry is enforced", async () => {
    const result = ctx.conductor.requestAttachment(ctx.sessionId, "Build a REST API with auth, tests, and docs");
    ctx.clock.advance(31 * 60_000);
    await ctx.conductor.tick();
    const approval = mustExist(
      listApprovals(ctx.db).find((a) => a.id === mustExist(result.approval, "result.approval").id),
      "listApprovals(ctx.db).find((a) => a.id === result.",
    );
    expect(approval.status).toBe("expired");
    const failure = await rejectionOf(ctx.conductor.decide(approval.id, "approved", "late"));
    expect(messageOf(failure).length).toBeGreaterThan(0);
  });
});
