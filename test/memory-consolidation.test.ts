import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema } from "#src/shared/schema.ts";
import { projectDir } from "#test/conductor-fixture.ts";

const PROJECT_ROOT = projectDir();

const DAY = 86_400_000;

function setup(memory: Partial<ConductorConfig["memory"]> = {}) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: PROJECT_ROOT,
    config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, ...memory } },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "m", rootPath: PROJECT_ROOT }),
    "conductor.registerWorkspace({ name:  m , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  return { db, clock, conductor, workspace, session };
}

describe("memory consolidation", () => {
  test("duplicates collapse to the newest copy", () => {
    const ctx = setup();
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "We use WAL mode" });
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "we   USE wal MODE" });
    const counts = ctx.conductor.consolidateMemories();
    expect(counts.duplicates).toBe(1);
    const rows = checkedRows(z.object({ text: z.string() }), ctx.db.query("SELECT text FROM memories").all());
    expect(rows.length).toBe(1);
    // The newest row (the second insert) survives.
    expect(mustExist(rows[0], "rows[0]").text).toBe("we   USE wal MODE");
  });

  test("an old unlinked memory is dropped when the window is set", () => {
    const ctx = setup({ consolidateDays: 1 });
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "old fact" });
    const counts = ctx.conductor.consolidateMemories(ctx.clock.now() + 2 * DAY);
    expect(counts.stale).toBe(1);
    expect(
      mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM memories").get()), "row").n,
    ).toBe(0);
  });

  test("0 disables the stale window", () => {
    const ctx = setup({ consolidateDays: 0 });
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "old fact" });
    expect(ctx.conductor.consolidateMemories(ctx.clock.now() + 365 * DAY).stale).toBe(0);
    expect(
      mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM memories").get()), "row").n,
    ).toBe(1);
  });

  test("the per-workspace cap drops the oldest unlinked memories", () => {
    const ctx = setup({ maxPerWorkspace: 2 });
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "first memory" });
    ctx.clock.advance(10);
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "second memory" });
    ctx.clock.advance(10);
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "third memory" });
    const counts = ctx.conductor.consolidateMemories();
    expect(counts.overflow).toBe(1);
    const texts = checkedRows(
      z.object({ text: z.string() }),
      ctx.db.query("SELECT text FROM memories ORDER BY created_at").all(),
    ).map((r) => r.text);
    expect(texts).toEqual(["second memory", "third memory"]);
  });

  test("a plan-linked memory survives even when old and over the cap", () => {
    const ctx = setup({ consolidateDays: 1, maxPerWorkspace: 1 });
    ctx.conductor.attachSession(ctx.session.id, "tester");
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "linked",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, planId: plan.id, kind: "note", text: "linked memory" });
    ctx.clock.advance(10);
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "newer unlinked" });
    const counts = ctx.conductor.consolidateMemories(ctx.clock.now() + 5 * DAY);
    // Only the unlinked one is stale; the linked one is exempt.
    expect(counts.stale).toBe(1);
    const texts = checkedRows(z.object({ text: z.string() }), ctx.db.query("SELECT text FROM memories").all()).map(
      (r) => r.text,
    );
    expect(texts).toContain("linked memory");
  });

  test("tick consolidates at most once a day", () => {
    const ctx = setup();
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "same" });
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "same" });
    void ctx.conductor.tick();
    expect(
      mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM memories").get()), "row").n,
    ).toBe(1);
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "same" });
    ctx.clock.advance(1000);
    void ctx.conductor.tick();
    expect(
      mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM memories").get()), "row").n,
    ).toBe(2);
    ctx.clock.advance(DAY);
    void ctx.conductor.tick();
    expect(
      mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM memories").get()), "row").n,
    ).toBe(1);
  });
});
