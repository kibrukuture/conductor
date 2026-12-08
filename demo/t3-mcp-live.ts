/**
 * Live end-to-end over the real T3 Code MCP endpoint.
 *
 *   conductor t3 login --url http://127.0.0.1:3773/mcp   # once
 *   bun run demo/t3-mcp-live.ts
 *
 * What it proves: Conductor injects a prompt into a real T3 chat, waits for the
 * turn to finish, verifies the result on disk, then injects the next step by
 * itself. No handholding between steps.
 *
 * Costs three real agent turns (one seed, two plan steps).
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { configuredModel } from "#src/app/configured-model.ts";
import { McpHttpClient } from "#src/app/mcp-http.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { OAuthClient } from "#src/runtime/oauth.ts";
import { decodeT3Thread, recordOf } from "#src/runtime/payloads.ts";
import { T3CodeAdapter } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, sleep } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const MCP_URL = process.env["T3_MCP_URL"] ?? "http://127.0.0.1:3773/mcp";
const PROJECT_ID = process.env["T3_PROJECT_ID"] ?? "48cf90b3-76b9-48b8-9f4c-fe1f6e7b1742";
const PROVIDER = process.env["T3_PROVIDER"] ?? "opencode";
const MODEL = process.env["T3_MODEL"] ?? configuredModel("execute");
const TURN_TIMEOUT_MS = 5 * 60_000;
const PLAN_TIMEOUT_MS = 12 * 60_000;
const stamp = Date.now();
const dirName = `conductor-live-${stamp}`;

const timed = (what: string) => console.log(`[${new Date().toISOString()}] ${what}`);

const client = new McpHttpClient({ url: MCP_URL, oauth: new OAuthClient(MCP_URL) });
const adapter = new T3CodeAdapter(client, {
  projectId: PROJECT_ID,
  runtimeMode: "auto",
  workspaceStrategy: { type: "root" },
  modelSelection: { provider: PROVIDER, model: MODEL },
});

async function waitForThread(threadId: string, timeoutMs: number): Promise<"completed" | "failed"> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const events = await adapter.poll();
    const event = events.find((e) => e.payload["sessionId"] === threadId);
    if (event?.type === "turn_completed") return "completed";
    if (event?.type === "run_failed") return "failed";
    await sleep(2000);
  }
  throw new Error(`thread ${threadId} did not finish in ${timeoutMs}ms`);
}

// 1. Seed one real chat.
timed("launching a T3 thread");
const seed = await adapter.sendPrompt("", "Reply with exactly: ready", { idempotencyKey: `seed-${stamp}` });
const threadId = seed.sessionId;
timed(`thread ${threadId}, waiting for the seed turn`);
if ((await waitForThread(threadId, TURN_TIMEOUT_MS)) !== "completed") throw new Error("seed turn failed");

// 2. Find where that thread actually runs.
const session = await adapter.getSession(threadId);
const raw = decodeT3Thread(session.raw);
const project = recordOf(await client.callTool("t3_project_read", { projectId: PROJECT_ID }));
const projectBody = recordOf(project["project"]);
const workspaceRoot =
  raw?.worktreePath ??
  (typeof projectBody["workspaceRoot"] === "string" ? projectBody["workspaceRoot"] : undefined) ??
  (typeof project["workspaceRoot"] === "string" ? project["workspaceRoot"] : undefined);
if (!workspaceRoot) throw new Error("could not resolve the thread workspace");
timed(`workspace ${workspaceRoot}`);
const liveDir = join(workspaceRoot, dirName);
if (existsSync(liveDir)) rmSync(liveDir, { recursive: true, force: true });

// 3. Conductor drives two dependent steps in that same chat.
const db = openDatabase(":memory:");
const conductor = new Conductor({
  db,
  runtime: adapter,
  ownerId: `live-${stamp}`,
  workspaceRoot,
  config: { ...DEFAULT_CONFIG, daemon: { ...DEFAULT_CONFIG.daemon, maxConcurrent: 1 } },
});
const workspace = mustExist(
  conductor.registerWorkspace({ name: "t3-live", rootPath: workspaceRoot }),
  "conductor.registerWorkspace({ name:  t3-live , roo",
);
const conductorSession = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: threadId });
conductor.attachSession(conductorSession.id, "live");

const inputPath = `${dirName}/input.json`;
const outputPath = `${dirName}/output.json`;
const plan = conductor.createPlan({
  sessionId: conductorSession.id,
  title: "live two-step chain",
  goal: "Produce a small JSON pipeline in two dependent steps.",
  steps: [
    {
      key: "seed",
      title: "write the input",
      description: `Create the file ${inputPath} containing exactly {"value": 41}`,
      acceptance: [
        {
          kind: "command",
          command: `bun -e 'const j=require(process.cwd()+"/${inputPath}"); if(j.value!==41) process.exit(1)'`,
        },
      ],
      maxAttempts: 2,
    },
    {
      key: "increment",
      title: "increment the value",
      description: `Read ${inputPath}, add 1 to its value, and write ${outputPath} containing {"value": 42}`,
      dependsOn: ["seed"],
      acceptance: [
        {
          kind: "command",
          command: `bun -e 'const j=require(process.cwd()+"/${outputPath}"); if(j.value!==42) process.exit(1)'`,
        },
      ],
      maxAttempts: 2,
    },
  ],
});
const submitted = conductor.submitPlan(plan.id);
if (submitted.approval) await conductor.decide(submitted.approval.id, "approved", "live");

const started = Date.now();
let lastState = "";
while (Date.now() - started < PLAN_TIMEOUT_MS) {
  const result = await conductor.tick();
  const status = mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status;
  const state = `${status} ${getPlanSteps(db, plan.id)
    .map((s) => `${s.key}:${s.status}:${s.attempt_count}`)
    .join(" ")}`;
  if (state !== lastState) {
    timed(`tick ${JSON.stringify(result)} -> ${state}`);
    lastState = state;
  }
  if (status === "done" || status === "blocked" || status === "cancelled") break;
  await sleep(1000);
}

const finalStatus = mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status;
timed(`plan ${finalStatus}, runs ${listRuns(db).length}`);
rmSync(liveDir, { recursive: true, force: true });
if (finalStatus !== "done") {
  console.error("live MCP run did not complete the plan");
  process.exit(1);
}
console.log("live T3 MCP end-to-end OK: prompt injected, turn awaited, next step dispatched automatically");
