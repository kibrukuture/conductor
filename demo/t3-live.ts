/**
 * Live end-to-end: Conductor drives a real T3 Code thread through the
 * documented `t3 thread` host-scripting CLI.
 *
 *   bun run demo/t3-live.ts
 *
 * Costs one real agent turn for the seed and one for the plan step.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { configuredModel } from "#src/app/configured-model.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { decodeT3Thread } from "#src/runtime/payloads.ts";
import { T3CliAdapter } from "#src/runtime/t3-cli.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, sleep } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const projectRoot = process.cwd();

const adapter = new T3CliAdapter({
  projectPath: projectRoot,
  provider: process.env["T3_PROVIDER"] ?? "opencode",
  model: process.env["T3_MODEL"] ?? configuredModel("execute"),
});

async function waitFor<T>(what: string, fn: () => Promise<T | null>, timeoutMs: number): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await sleep(2000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Seed an idle thread so Conductor has a session to drive, unless one is given.
let threadId = process.env["T3_THREAD_ID"] ?? "";
if (!threadId) {
  const seed = await adapter.sendPrompt("", "Reply with the single word: ready", { idempotencyKey: "seed" });
  threadId = seed.runtimeRunId;
  await waitFor(
    "seed turn",
    async () => {
      const events = await adapter.poll();
      return events.find((e) => e.type === "turn_completed" || e.type === "run_failed") ?? null;
    },
    10 * 60_000,
  );
}
console.log("thread:", threadId);

// A T3 thread runs in its project checkout or a worktree. Conductor's
// workspace root has to be that same directory or verification checks the
// wrong filesystem.
const threadInfo = await adapter.getSession(threadId);
const root = decodeT3Thread(threadInfo.raw)?.worktreePath ?? projectRoot;
const target = join(root, "t3-e2e.txt");
if (existsSync(target)) rmSync(target);
console.log("workspace:", root);

const db = openDatabase(":memory:");
const conductor = new Conductor({
  db,
  runtime: adapter,
  ownerId: "t3-live",
  workspaceRoot: root,
  config: {
    ...DEFAULT_CONFIG,
    daemon: {
      ...DEFAULT_CONFIG.daemon,
      maxConcurrent: 1,
      minFreeBytes: 0,
    },
  },
});
const workspace = mustExist(
  conductor.registerWorkspace({ name: "t3-live", rootPath: root }),
  "conductor.registerWorkspace({ name:  t3-live , roo",
);
const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: threadId });
conductor.attachSession(session.id, "live");

const plan = conductor.createPlan({
  sessionId: session.id,
  title: "t3 live",
  goal: "Create the file t3-e2e.txt in the workspace root.",
  steps: [
    {
      key: "s1",
      title: "write the file",
      description: "Create t3-e2e.txt containing exactly the text: t3 works",
      acceptance: [{ kind: "file", path: "t3-e2e.txt", contains: "t3 works" }],
      maxAttempts: 2,
    },
  ],
});
const submitted = conductor.submitPlan(plan.id);
if (submitted.approval) await conductor.decide(submitted.approval.id, "approved", "live");

for (let i = 0; i < 300 && getPlan(db, plan.id)?.status !== "done"; i++) {
  const result = await conductor.tick();
  if (result.dispatched || result.verified || result.events) {
    console.log(
      "tick",
      i,
      JSON.stringify(result),
      getPlanSteps(db, plan.id)
        .map((s) => `${s.key}:${s.status}`)
        .join(" "),
    );
  }
  await sleep(2000);
}

const status = mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status;
const content = existsSync(target) ? readFileSync(target, "utf8") : "(missing)";
console.log("plan:", status, "file:", JSON.stringify(content.trim()));
if (status !== "done") {
  console.error("live T3 run did not finish the plan");
  process.exit(1);
}
rmSync(target, { force: true });
console.log("live T3 end-to-end OK");
