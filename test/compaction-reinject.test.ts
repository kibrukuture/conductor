import { describe, expect, test } from "bun:test";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

function setup(options: { agents?: string | null; symlinkTo?: string; reinjectTokens?: number } = {}) {
  const ctx = makeCtx({ attach: true });
  const root = ctx.root;
  if (options.symlinkTo) {
    symlinkSync(options.symlinkTo, join(root, "AGENTS.md"));
  } else if (options.agents !== null) {
    writeFileSync(join(root, "AGENTS.md"), options.agents ?? "# Conductor\n\nShort rules.\n");
  }
  const prompts: string[] = [];
  const runtime = new FakeRuntime({ now: () => ctx.clock.now(), onPrompt: (_s, prompt) => prompts.push(prompt) });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db: ctx.db,
    clock: ctx.clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, seatAllocation: false, graphAdmission: false },
      compaction: {
        ...DEFAULT_CONFIG.compaction,
        enabled: true,
        pressureRatio: 0.8,
        keepRecentItems: 2,
        contextReinjectTokens: options.reinjectTokens ?? 300,
      },
    } satisfies ConductorConfig,
  });
  const plan = conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "reinject",
    goal: "keep the rules",
    steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
  });
  return { ctx, conductor, plan, prompts, runtime };
}

async function pressure(
  ctx: ReturnType<typeof setup>["ctx"],
  conductor: Conductor,
  runtime: FakeRuntime,
): Promise<void> {
  await Promise.resolve();
  for (let n = 0; n < 6; n++) {
    conductor.ingestRuntimeEvent({
      source: "opencode",
      sourceEventId: `e${n}`,
      type: "turn_completed",
      payload: { sessionId: "rt-1", summary: `turn ${n} ${"x".repeat(3000)}` },
      receivedAt: ctx.clock.now() + n,
    });
  }
  runtime.setContextUsage("rt-1", { tokens: 900, limit: 1000 });
}

describe("project rules after a handoff", () => {
  test("the next prompt carries the AGENTS.md heading", async () => {
    const { ctx, conductor, plan, prompts, runtime } = setup();
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await pressure(ctx, conductor, runtime);
    await conductor.tick();
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts[0]).toContain("Project rules (AGENTS.md):");
    expect(prompts[0]).toContain("# Conductor");
  });

  test("a huge AGENTS.md is truncated to the cap", async () => {
    const lines = Array.from({ length: 400 }, (_, n) => `rule ${n} ${"word ".repeat(12)}`);
    const { ctx, conductor, plan, prompts, runtime } = setup({ agents: lines.join("\n"), reinjectTokens: 40 });
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await pressure(ctx, conductor, runtime);
    await conductor.tick();
    expect(prompts[0]).toContain("[...truncated]");
    expect(prompts[0]).not.toContain("rule 399");
  });

  test("a missing AGENTS.md adds nothing", async () => {
    const { ctx, conductor, plan, prompts, runtime } = setup({ agents: null });
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await pressure(ctx, conductor, runtime);
    await conductor.tick();
    expect(prompts[0]).not.toContain("Project rules");
  });

  test("a symlink outside the workspace is never read", async () => {
    const outside = join(mkdtempSync(join(tmpdir(), "conductor-outside-")), "AGENTS.md");
    writeFileSync(outside, "TOP SECRET OUTSIDE CONTENT");
    const { ctx, conductor, plan, prompts, runtime } = setup({ symlinkTo: outside });
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await pressure(ctx, conductor, runtime);
    await conductor.tick();
    expect(prompts[0]).not.toContain("TOP SECRET OUTSIDE CONTENT");
    expect(prompts[0]).not.toContain("Project rules");
  });
});
