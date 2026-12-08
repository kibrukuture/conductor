/**
 * Live end-to-end: a small to-do app built by a multi-step plan inside one
 * isExisting T3 chat, each step a real turn, then cleaned up.
 *
 *   conductor t3 login --url http://127.0.0.1:3773/mcp
 *   bun run bench/live-todo.ts
 *
 * Reuses an isExisting completed thread (T3_THREAD_ID overrides). Costs 3 turns.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runAcceptance } from "#src/agent/verify.ts";
import { configuredModel } from "#src/app/configured-model.ts";
import { McpHttpClient } from "#src/app/mcp-http.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { OAuthClient } from "#src/runtime/oauth.ts";
import { decodeT3Thread } from "#src/runtime/payloads.ts";
import { T3CodeAdapter } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, sleep } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const MCP_URL = process.env["T3_MCP_URL"] ?? "http://127.0.0.1:3773/mcp";
const PROJECT_ID = process.env["T3_PROJECT_ID"] ?? "48cf90b3-76b9-48b8-9f4c-fe1f6e7b1742";
const PLAN_TIMEOUT_MS = 20 * 60_000;
const stamp = Date.now();
const timed = (what: string) => console.log(`[${new Date().toISOString()}] ${what}`);

const client = new McpHttpClient({ url: MCP_URL, oauth: new OAuthClient(MCP_URL) });
const adapter = new T3CodeAdapter(client, {
  projectId: PROJECT_ID,
  runtimeMode: "full-access",
  workspaceStrategy: { type: "root" },
  modelSelection: {
    provider: process.env["T3_PROVIDER"] ?? "opencode",
    model: process.env["T3_MODEL"] ?? configuredModel("execute"),
  },
});

// Reuse an isExisting chat: no new session is created.
let threadId = process.env["T3_THREAD_ID"] ?? "";
if (!threadId) {
  const sessions = await adapter.listSessions({ id: "live", rootPath: process.cwd() });
  const candidate = sessions.find(
    (s) => s.status === "idle" && (s.title ?? "").startsWith("Create the file conductor-smoke.txt"),
  );
  threadId = candidate?.id ?? "";
}
if (!threadId) {
  // No reusable chat: start exactly one and wait for its seed turn.
  const seed = await adapter.sendPrompt("", "Reply with exactly: ready", { idempotencyKey: `seed-${stamp}` });
  threadId = seed.sessionId;
  timed(`started chat ${threadId}`);
  const seedStart = Date.now();
  let seeded = false;
  while (Date.now() - seedStart < 5 * 60_000 && !seeded) {
    for (const event of await adapter.poll()) {
      if (event.payload["sessionId"] !== threadId) continue;
      if (event.type === "turn_completed") seeded = true;
      if (event.type === "run_failed") throw new Error("seed turn failed");
    }
    if (!seeded) await sleep(2000);
  }
  if (!seeded) throw new Error("seed turn timed out");
}
timed(`reusing chat ${threadId}`);

const info = await adapter.getSession(threadId);
const root = decodeT3Thread(info.raw)?.worktreePath;
if (!root) throw new Error("thread has no workspace path");
timed(`workspace ${root}`);
const todoDir = join(root, "todo");
if (existsSync(todoDir)) rmSync(todoDir, { recursive: true, force: true });

const db = openDatabase(":memory:");
const conductor = new Conductor({
  db,
  runtime: adapter,
  ownerId: `live-todo-${stamp}`,
  workspaceRoot: root,
  config: {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true },
    daemon: { ...DEFAULT_CONFIG.daemon, maxConcurrent: 1, staleRunMs: 5 * 60_000 },
  },
});
const workspace = mustExist(
  conductor.registerWorkspace({ name: "live-todo", rootPath: root }),
  "conductor.registerWorkspace({ name:  live-todo , r",
);
const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: threadId });
conductor.attachSession(session.id, "live");

const plan = conductor.createPlan({
  sessionId: session.id,
  title: "live todo app",
  goal: "Build a small to-do app in the todo/ directory, in three dependent steps.",
  steps: [
    {
      key: "store",
      title: "todo store and tests",
      description:
        "Create todo/store.ts exporting addTodo(title), listTodos() and toggleTodo(id) over an in-memory array with numeric ids. Create todo/store.test.ts with at least 3 bun:test tests covering add, list and toggle.",
      acceptance: [{ kind: "command", command: "bun test ./todo" }],
      maxAttempts: 3,
    },
    {
      key: "cli",
      title: "todo cli",
      description:
        'Create todo/cli.ts that reuses todo/store.ts: `bun todo/cli.ts add "milk"` adds a todo and prints the JSON list, `bun todo/cli.ts list` prints the JSON list, and `bun todo/cli.ts toggle <id>` toggles it.',
      dependsOn: ["store"],
      acceptance: [
        {
          kind: "command",
          command: `bun todo/cli.ts add milk && bun todo/cli.ts list | grep -q milk`,
        },
      ],
      maxAttempts: 3,
    },
    {
      key: "docs",
      title: "todo cli test and readme",
      description:
        "Add todo/cli.test.ts covering add, list and toggle through the CLI functions, and write todo/README.md documenting the add, list and toggle commands with examples.",
      dependsOn: ["cli"],
      acceptance: [{ kind: "command", command: "bun test ./todo && grep -q toggle todo/README.md" }],
      maxAttempts: 3,
    },
  ],
});

const submitted = conductor.submitPlan(plan.id);
if (submitted.approval) await conductor.decide(submitted.approval.id, "approved", "live");

const started = Date.now();
let last = "";
while (Date.now() - started < PLAN_TIMEOUT_MS) {
  const result = await conductor.tick();
  const status = mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status;
  const state = `${status} ${getPlanSteps(db, plan.id)
    .map((s) => `${s.key}:${s.status}:${s.attempt_count}`)
    .join(" ")}`;
  if (state !== last) {
    timed(`tick ${JSON.stringify(result)} -> ${state}`);
    last = state;
  }
  if (status === "done" || status === "blocked" || status === "cancelled") break;
  await sleep(1000);
}

const finalStatus = mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status;
const runs = listRuns(db);
timed(`plan ${finalStatus}, ${runs.length} runs, ${new Set(runs.map((r) => r.session_id)).size} session(s)`);

// Independent check, outside Conductor.
const check = await runAcceptance([{ kind: "command", command: "bun test ./todo" }], { workspaceRoot: root });
timed(`independent bun test: ${check.hasPassed ? "passed" : check.failureSummary}`);
rmSync(todoDir, { recursive: true, force: true });

if (finalStatus !== "done" || !check.hasPassed) {
  console.error("live todo run failed");
  process.exit(1);
}
console.log("live todo OK: three turns, one chat, each step verified");
