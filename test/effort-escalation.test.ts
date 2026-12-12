import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor, nextEffort } from "#src/engine/service.ts";
import { FakeRuntime, type RuntimeAdapter } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema } from "#src/shared/schema.ts";
import { jsonRecord, textIn } from "#test/checked-reads.ts";

function setup(options: { canSwitch: boolean } = { canSwitch: true }) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-effort-"));
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const adapter: RuntimeAdapter = options.canSwitch
    ? runtime
    : {
        id: runtime.id,
        listSessions: (workspace) => runtime.listSessions(workspace),
        getSession: (id) => runtime.getSession(id),
        sendPrompt: (sessionId, prompt, opts) => runtime.sendPrompt(sessionId, prompt, opts),
        interrupt: (sessionId) => runtime.interrupt(sessionId),
        replyPermission: (sessionId, requestId, decision) => runtime.replyPermission(sessionId, requestId, decision),
        subscribeEvents: () => runtime.subscribeEvents(),
        poll: () => runtime.poll(),
        capabilities: () => runtime.capabilities(),
      };
  const conductor = new Conductor({
    db,
    clock,
    runtime: adapter,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: {
      ...DEFAULT_CONFIG,
      models: {
        roles: { plan: [], execute: ["m#low", "m#medium", "m#high", "m#max"], review: [] },
        cooldownMs: 300_000,
        prices: {},
      },
    },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "e", rootPath: root }),
    "conductor.registerWorkspace({ name:  e , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "fails until max",
    goal: "g",
    steps: [
      {
        key: "s1",
        title: "one",
        description: "d",
        acceptance: [{ kind: "file", path: "never.txt", contains: "x" }],
        maxAttempts: 4,
      },
    ],
  });
  return { db, conductor, runtime, plan };
}

describe("effort escalation", () => {
  test("nextEffort climbs and stops at max", () => {
    expect(nextEffort("low")).toBe("medium");
    expect(nextEffort("medium")).toBe("high");
    expect(nextEffort("high")).toBe("max");
    expect(nextEffort("max")).toBeNull();
    expect(nextEffort(null)).toBeNull();
    expect(nextEffort("unknown")).toBeNull();
  });

  test("a first attempt uses the configured variant, each repair climbs one level", async () => {
    const ctx = setup();
    ctx.conductor.submitPlan(ctx.plan.id);
    for (let i = 0; i < 14; i++) await ctx.conductor.tick();

    const variants = ctx.runtime.modelSwitches.map((s) => s.variant);
    expect(variants[0]).toBe("low");
    const escalations = checkedRows(
      z.object({ after_json: z.string() }),
      ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'session.effort_escalated' ORDER BY rowid").all(),
    );
    const pairs = escalations.map((row) => {
      const parsed = jsonRecord(row.after_json);
      return `${textIn(parsed, "from")}->${textIn(parsed, "to")}`;
    });
    expect(pairs).toEqual(["low->medium", "medium->high", "high->max"]);
    // At max effort the step is stuck, not failed: Conductor reopens it at the
    // next repair level instead of leaving it blocked.
    const step = mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "getPlanSteps(ctx.db, ctx.plan.id)[0]");
    expect(step.status).not.toBe("done");
    expect(step.escalated_at).not.toBeNull();
  });

  test("a runtime without switchModel notes it once and keeps dispatching", async () => {
    const ctx = setup({ canSwitch: false });
    ctx.conductor.submitPlan(ctx.plan.id);
    for (let i = 0; i < 12; i++) await ctx.conductor.tick();
    const unsupported = mustExistRow(
      checkedRow(
        countRowSchema,
        ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.effort_unsupported'").get(),
      ),
      "row",
    );
    expect(unsupported.n).toBe(1);
    // It still ran every attempt rather than stopping.
    const runs = mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM runs").get()), "row");
    expect(runs.n).toBeGreaterThanOrEqual(2);
  });
});
