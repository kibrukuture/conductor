/**
 * Self-driving loop in the CURRENT T3 chat.
 *
 *   bun run bench/live-self.ts
 *
 * It resolves the thread whose worktree is this directory, drives a two-step
 * plan in it, and verifies each step. Every injected prompt becomes the next
 * turn of the same chat: no new session is created. A prompt is never sent
 * while a turn is in flight; the loop waits for the previous one to finish.
 *
 * Run it in the background, then let the chat continue itself.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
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
const PLAN_TIMEOUT_MS = 15 * 60_000;
const stamp = Date.now();
const timed = (what: string) => console.log(`[${new Date().toISOString()}] ${what}`);

const client = new McpHttpClient({ url: MCP_URL, oauth: new OAuthClient(MCP_URL) });
const adapter = new T3CodeAdapter(client);

// The current chat is the thread whose worktree contains this directory.
const cwd = process.cwd();
const sessions = await adapter.listSessions({ id: "self", rootPath: cwd });
let threadId = process.env["T3_THREAD_ID"] ?? "";
if (!threadId) {
  // t3_thread_list omits worktreePath, so read candidates until one matches.
  for (const candidate of sessions) {
    if (candidate.status === "unknown") continue;
    try {
      const info = await adapter.getSession(candidate.id);
      const raw = decodeT3Thread(info.raw);
      const path = raw?.worktreePath;
      if (path && (cwd === path || cwd.startsWith(`${path}/`))) {
        threadId = candidate.id;
        break;
      }
    } catch {}
  }
}
if (!threadId) throw new Error("could not resolve the current thread; set T3_THREAD_ID");
timed(`driving the current chat ${threadId}`);

const root = cwd;
for (const name of ["self-loop-1.txt", "self-loop-2.txt"]) rmSync(join(root, name), { force: true });

const db = openDatabase(":memory:");
const conductor = new Conductor({
  db,
  runtime: adapter,
  ownerId: `self-${stamp}`,
  workspaceRoot: root,
  config: {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true },
    daemon: { ...DEFAULT_CONFIG.daemon, maxConcurrent: 1 },
  },
});
const workspace = mustExist(
  conductor.registerWorkspace({ name: "self", rootPath: root }),
  "conductor.registerWorkspace({ name:  self , rootPa",
);
const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: threadId });
conductor.attachSession(session.id, "self");

const plan = conductor.createPlan({
  sessionId: session.id,
  title: "self loop test",
  goal: "Prove the loop continues this same chat without a new session.",
  steps: [
    {
      key: "one",
      title: "first self-loop file",
      description: "Create the file self-loop-1.txt in the workspace root containing exactly: loop one",
      acceptance: [{ kind: "file", path: "self-loop-1.txt", contains: "loop one" }],
      maxAttempts: 2,
    },
    {
      key: "two",
      title: "second self-loop file",
      description: "Create the file self-loop-2.txt in the workspace root containing exactly: loop two",
      dependsOn: ["one"],
      acceptance: [{ kind: "file", path: "self-loop-2.txt", contains: "loop two" }],
      maxAttempts: 2,
    },
  ],
});

const submitted = conductor.submitPlan(plan.id);
if (submitted.approval) await conductor.decide(submitted.approval.id, "approved", "self");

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
  await sleep(2000);
}

const finalStatus = mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status;
timed(
  `plan ${finalStatus}, ${listRuns(db).length} runs, ${new Set(listRuns(db).map((r) => r.session_id)).size} session(s)`,
);
const ok =
  finalStatus === "done" && existsSync(join(root, "self-loop-1.txt")) && existsSync(join(root, "self-loop-2.txt"));
for (const name of ["self-loop-1.txt", "self-loop-2.txt"]) rmSync(join(root, name), { force: true });
if (!ok) {
  console.error("self loop failed");
  process.exit(1);
}
console.log("self loop OK: two queued prompts continued this same chat");
