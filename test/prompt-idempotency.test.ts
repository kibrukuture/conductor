import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows, idRowSchema } from "#src/shared/schema.ts";

const MARKER = (runId: string) => `<!-- conductor:run:${runId} -->`;

describe("runtime send idempotency", () => {
  test("the fake runtime path is unaffected", async () => {
    const runtime = new FakeRuntime();
    runtime.addSession("rt-1", "ws");
    const handle = await runtime.sendPrompt("rt-1", `work\n\n${MARKER("run-1")}`, { idempotencyKey: "run-1" });
    expect(handle.deduplicated).toBeUndefined();
  });

  test("dispatch appends the run marker to the prompt", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-marker-"));
    const prompts: string[] = [];
    const runtime = new FakeRuntime({ now: () => clock.now(), onPrompt: (_s, p) => prompts.push(p) });
    runtime.addSession("rt-1", "ws");
    const conductor = new Conductor({ db, clock, runtime, ownerId: "d", workspaceRoot: root });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "m", rootPath: root }),
      "conductor.registerWorkspace({ name:  m , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "tester");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    conductor.submitPlan(plan.id);
    await conductor.tick();
    const run = mustExistRow(checkedRow(idRowSchema, db.query("SELECT id FROM runs LIMIT 1").get()), "row");
    expect(prompts[0]).toContain(MARKER(run.id));
  });

  test("a deduplicated send is audited", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-dedup-"));
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt-1", "ws");
    const original = runtime.sendPrompt.bind(runtime);
    runtime.sendPrompt = async (...args: Parameters<FakeRuntime["sendPrompt"]>) => ({
      ...(await original(...args)),
      deduplicated: true,
    });
    const conductor = new Conductor({ db, clock, runtime, ownerId: "d", workspaceRoot: root });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "d", rootPath: root }),
      "conductor.registerWorkspace({ name:  d , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "tester");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    conductor.submitPlan(plan.id);
    await conductor.tick();
    const audit = checkedRows(
      z.object({ action: z.string() }),
      db.query("SELECT action FROM audit_log WHERE action = 'session.prompt_deduplicated'").all(),
    );
    expect(audit.length).toBe(1);
  });
});
