import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

function setup(maxTokens = 300) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-mem-prompt-"));
  const prompts: string[] = [];
  const runtime = new FakeRuntime({ now: () => clock.now(), onPrompt: (_s, p) => prompts.push(p) });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, maxTokens } },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "m", rootPath: root }),
    "conductor.registerWorkspace({ name:  m , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, clock, conductor, workspace, session, prompts };
}

async function dispatchStep(ctx: ReturnType<typeof setup>, title: string, description: string) {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.session.id,
    title: "p",
    goal: "g",
    steps: [{ key: "s1", title, description, acceptance: [] }],
  });
  const submitted = ctx.conductor.submitPlan(plan.id);
  await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
  await ctx.conductor.tick();
  return mustExist(ctx.prompts.at(-1), "ctx.prompts.at(-1)");
}

describe("memory in prompts", () => {
  test("a relevant memory appears in the dispatched prompt", async () => {
    const ctx = setup();
    ctx.conductor.remember({
      workspaceId: ctx.workspace.id,
      kind: "decision",
      text: "the parser must reject trailing commas",
    });
    const prompt = await dispatchStep(ctx, "fix the parser", "handle a trailing comma");
    expect(prompt).toContain("Relevant memory:");
    expect(prompt).toContain("reject trailing commas");
  });

  test("an unrelated memory does not appear", async () => {
    const ctx = setup();
    ctx.conductor.remember({ workspaceId: ctx.workspace.id, kind: "note", text: "the billing service uses postgres" });
    const prompt = await dispatchStep(ctx, "fix the parser", "handle a trailing comma");
    expect(prompt).not.toContain("postgres");
  });

  test("another workspace's memory never appears", async () => {
    const ctx = setup();
    const other = mustExist(
      ctx.conductor.registerWorkspace({ name: "other", rootPath: `${ctx.conductor.workspaceRoot}/other` }),
      "ctx.conductor.registerWorkspace({ name:  other , r",
    );
    ctx.conductor.remember({ workspaceId: other.id, kind: "note", text: "parser secret from another workspace" });
    const prompt = await dispatchStep(ctx, "fix the parser", "handle a trailing comma");
    expect(prompt).not.toContain("another workspace");
  });

  test("the memory budget caps a huge memory set", async () => {
    const ctx = setup(40);
    for (let i = 0; i < 20; i++) {
      ctx.conductor.remember({
        workspaceId: ctx.workspace.id,
        kind: "note",
        text: `parser memory number ${i} with quite a lot of extra words to make it long`,
      });
    }
    const prompt = await dispatchStep(ctx, "fix the parser", "handle the parser");
    const included = [...prompt.matchAll(/parser memory number (\d+)/g)].map((m) => m[1]);
    expect(included.length).toBeGreaterThan(0);
    expect(included.length).toBeLessThan(20);
    const section = mustExist(
      mustExist(prompt.split("Relevant memory:")[1], "prompt.split( Relevant memory: )[1]").split("##")[0],
      "prompt.split( Relevant memory: )[1]!.split( ## )[0",
    );
    expect(Math.ceil(section.length / 4)).toBeLessThanOrEqual(40 + 5);
  });
});
