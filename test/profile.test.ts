import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const DISCIPLINE = "write a 2-3 line approach before editing";

function setup(profile: ConductorConfig["prompt"]["profile"]) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-profile-"));
  const prompts: string[] = [];
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_sessionId, prompt) => {
      prompts.push(prompt);
      const key = /## Current step\n(\w+):/.exec(prompt)?.[1];
      if (key === "s1") writeFileSync(join(root, "a.txt"), "one");
    },
  });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: { ...DEFAULT_CONFIG, prompt: { ...DEFAULT_CONFIG.prompt, profile } },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "p", rootPath: root }),
    "conductor.registerWorkspace({ name:  p , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, clock, conductor, root, session, prompts };
}

async function run(ctx: ReturnType<typeof setup>, step: Parameters<Conductor["createPlan"]>[0]["steps"][number]) {
  const plan = ctx.conductor.createPlan({ sessionId: ctx.session.id, title: "p", goal: "g", steps: [step] });
  const submitted = ctx.conductor.submitPlan(plan.id);
  await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
  await ctx.conductor.tick();
  return mustExist(ctx.prompts[0], "ctx.prompts[0]");
}

const COMMAND_STEP = {
  key: "s1",
  title: "run the suite",
  description: "check everything",
  acceptance: [{ kind: "command" as const, command: "bun test" }],
};

const PLAIN_STEP = {
  key: "s1",
  title: "read the notes",
  description: "look at the changelog",
  acceptance: [{ kind: "file" as const, path: "a.txt", contains: "one" }],
};

describe("prompt profile", () => {
  test("auto is deliberate when a step has a command acceptance", async () => {
    const prompt = await run(setup("auto"), COMMAND_STEP);
    expect(prompt).toContain(DISCIPLINE);
  });

  test("auto is deliberate when the description names a code change", async () => {
    const prompt = await run(setup("auto"), { ...PLAIN_STEP, description: "refactor the parser" });
    expect(prompt).toContain(DISCIPLINE);
  });

  test("auto is concise for a plain step", async () => {
    const prompt = await run(setup("auto"), PLAIN_STEP);
    expect(prompt).not.toContain(DISCIPLINE);
  });

  test("an explicit concise wins over a command step", async () => {
    const prompt = await run(setup("concise"), COMMAND_STEP);
    expect(prompt).not.toContain(DISCIPLINE);
  });

  test("an explicit deliberate wins over a plain step", async () => {
    const prompt = await run(setup("deliberate"), PLAIN_STEP);
    expect(prompt).toContain(DISCIPLINE);
  });
});
