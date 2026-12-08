import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime, type McpToolClient, T3CodeAdapter } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const MARKER = (runId: string) => `<!-- conductor:run:${runId} -->`;

function mockClient(threadItems: { type: string; text?: string; runId?: string }[]) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const client: McpToolClient = {
    async callTool(name, args) {
      await Promise.resolve();
      calls.push({ name, args });
      if (name === "t3_thread_read") {
        const view = typeof args["view"] === "string" ? args["view"] : undefined;
        if (view === "messages") return { items: threadItems };
        return { thread: { threadId: "th_1", status: "idle", latestRunId: "run_old" }, recentRuns: [] };
      }
      if (name === "t3_thread_send") return { threadId: "th_1", runId: "run_new" };
      return {};
    },
  };
  return { client, calls };
}

describe("runtime send idempotency", () => {
  test("a prompt whose marker is already in the thread is not sent again", async () => {
    const { client, calls } = mockClient([
      { type: "user_message", text: `do the work\n\n${MARKER("run-1")}`, runId: "run_t3_existing" },
    ]);
    const adapter = new T3CodeAdapter(client);
    const handle = await adapter.sendPrompt("th_1", `do the work\n\n${MARKER("run-1")}`, { idempotencyKey: "run-1" });
    expect(handle.deduplicated).toBe(true);
    expect(handle.runtimeRunId).toBe("run_t3_existing");
    expect(calls.some((c) => c.name === "t3_thread_send")).toBe(false);
  });

  test("a different run id is not deduplicated", async () => {
    const { client, calls } = mockClient([
      { type: "user_message", text: `do the work\n\n${MARKER("run-1")}`, runId: "run_t3_existing" },
    ]);
    const adapter = new T3CodeAdapter(client);
    const handle = await adapter.sendPrompt("th_1", `do the work\n\n${MARKER("run-2")}`, { idempotencyKey: "run-2" });
    expect(handle.deduplicated).toBeUndefined();
    expect(calls.some((c) => c.name === "t3_thread_send")).toBe(true);
  });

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
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await conductor.tick();
    const run = mustExistRow(rowOf<{ id: string }>(db.query("SELECT id FROM runs LIMIT 1").get()), "row");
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
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await conductor.tick();
    const audit = rowsOf<{
      action: string;
    }>(db.query("SELECT action FROM audit_log WHERE action = 'session.prompt_deduplicated'").all());
    expect(audit.length).toBe(1);
  });
});
