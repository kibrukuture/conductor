/**
 * The hard six-step project, driven in the CURRENT chat.
 *
 *   bun run bench/live-hard-self.ts
 *
 * Launches nothing new: it finds the thread whose worktree is this directory and
 * injects each step into it, one at a time, only after the previous step is
 * verified. Run it in the background so the loop can wait for this turn to end.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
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
const PLAN_TIMEOUT_MS = 60 * 60_000;
const stamp = Date.now();
const timed = (what: string) => console.log(`[${new Date().toISOString()}] ${what}`);

const client = new McpHttpClient({ url: MCP_URL, oauth: new OAuthClient(MCP_URL) });
const adapter = new T3CodeAdapter(client, {
  sendMode: "auto",
  projectId: PROJECT_ID,
  modelSelection: {
    provider: process.env["T3_PROVIDER"] ?? "opencode",
    model: process.env["T3_MODEL"] ?? configuredModel("execute"),
  },
});

const cwd = process.cwd();
const sessions = await adapter.listSessions({ id: "self", rootPath: cwd });
let threadId = process.env["T3_THREAD_ID"] ?? "";
if (!threadId) {
  for (const candidate of sessions) {
    if (candidate.status === "unknown") continue;
    try {
      const info = await adapter.getSession(candidate.id);
      const path = decodeT3Thread(info.raw)?.worktreePath;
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
const projectDir = join(root, "hardurl");
if (existsSync(projectDir)) rmSync(projectDir, { recursive: true, force: true });

const db = openDatabase(":memory:");
const conductor = new Conductor({
  db,
  runtime: adapter,
  ownerId: `hard-self-${stamp}`,
  workspaceRoot: root,
  config: {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true },
    daemon: { ...DEFAULT_CONFIG.daemon, maxConcurrent: 1, staleRunMs: 10 * 60_000 },
    prompt: { tokenBudget: 16_000, profile: "deliberate" },
  },
});
const workspace = mustExist(
  conductor.registerWorkspace({ name: "hard-self", rootPath: root }),
  "conductor.registerWorkspace({ name:  hard-self , r",
);
const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: threadId });
conductor.attachSession(session.id, "hard");

const plan = conductor.createPlan({
  sessionId: session.id,
  title: "hardurl: a containerized URL shortener",
  goal: "Build a small but production-shaped URL shortener in hardurl/: a researched persistence choice, a SQLite store, a Bun HTTP server, a working container, a live smoke test, and docs. Every step is tested before the next is injected.",
  steps: [
    {
      key: "research",
      title: "research the persistence choice",
      description:
        "Write hardurl/docs/research.md comparing bun:sqlite (WAL), a JSON file, and in-memory storage for a URL shortener that must survive restarts and handle concurrent writes. Use web search if your tools allow it, otherwise use your own knowledge and say 'no web access' explicitly. Include a 'Decision' section, a trade-off table with at least three rows (durability, concurrency, operational cost), and a 'Sources' section listing URLs or 'no web access'.",
      acceptance: [
        {
          kind: "command",
          command:
            "grep -qi decision hardurl/docs/research.md && grep -qi sqlite hardurl/docs/research.md && grep -qi sources hardurl/docs/research.md",
        },
      ],
      maxAttempts: 2,
    },
    {
      key: "store",
      title: "SQLite store with collision handling",
      description:
        "Create hardurl/src/store.ts using bun:sqlite in WAL mode with table short_links(code TEXT PRIMARY KEY, url TEXT NOT NULL, created_at INTEGER NOT NULL). Export createStore(path), shorten(url, customCode?), resolve(code). shorten is idempotent for the same URL (returns the isExisting code). A collision retries with a new random code up to 5 times, then throws. Write hardurl/src/store.test.ts covering round trip, custom code conflict, idempotent shorten, and persistence across reopen.",
      dependsOn: ["research"],
      acceptance: [{ kind: "command", command: "bun test ./hardurl" }],
      maxAttempts: 3,
    },
    {
      key: "http",
      title: "Bun HTTP server with tests",
      description:
        "Create hardurl/src/server.ts exporting createServer({store, port}) using Bun.serve. Routes: POST /shorten with JSON {url, code?} returns 201 {code, shortUrl}; GET /:code redirects 302 to the URL; GET /health returns {ok:true}; an invalid URL is 400; an unknown code is 404. All errors are JSON. Write hardurl/src/server.test.ts that starts the server on port 0 and tests every route, including the redirect Location header.",
      dependsOn: ["store"],
      acceptance: [{ kind: "command", command: "bun test ./hardurl" }],
      maxAttempts: 3,
    },
    {
      key: "container",
      title: "Dockerfile, compose and image build",
      description:
        "Create hardurl/Dockerfile (multi-stage, final stage from oven/bun, non-root 'USER bun', EXPOSE 3000, HEALTHCHECK hitting /health, CMD starting the server on port 3000 with the database under /data), hardurl/docker-compose.yml publishing 3000 and a named volume for /data, hardurl/.dockerignore excluding node_modules, .git, *.db and .conductor, and hardurl/src/index.ts that starts the server on PORT (default 3000) with the store at DATABASE_PATH (default hardurl/data.db). The Docker daemon is running: the image must build.",
      dependsOn: ["http"],
      acceptance: [{ kind: "command", command: "docker build -q -t hardurl-test hardurl" }],
      maxAttempts: 3,
    },
    {
      key: "smoke",
      title: "live container smoke test",
      description:
        "Create hardurl/scripts/smoke-container.sh that builds hardurl-test, runs it detached on host port 3099, waits for GET /health, POSTs /shorten for https://example.com, follows the returned code with a redirect check to https://example.com, and always removes the container (trap). Make it executable and make it pass when run with bash.",
      dependsOn: ["container"],
      acceptance: [{ kind: "command", command: "bash hardurl/scripts/smoke-container.sh" }],
      maxAttempts: 3,
    },
    {
      key: "docs",
      title: "README and final suite",
      description:
        "Write hardurl/README.md documenting the architecture (a table or diagram), the API with curl examples for /shorten, the redirect and /health, how to run the tests, how to run locally, how to build and run the container, and where data is stored. Then run the whole test suite.",
      dependsOn: ["smoke"],
      acceptance: [
        {
          kind: "command",
          command:
            "bun test ./hardurl && grep -q curl hardurl/README.md && grep -q Dockerfile hardurl/README.md && grep -qi architecture hardurl/README.md",
        },
      ],
      maxAttempts: 3,
    },
  ],
});

const submitted = conductor.submitPlan(plan.id);
if (submitted.approval) await conductor.decide(submitted.approval.id, "approved", "hard");

const started = Date.now();
const seen = new Set<string>();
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
  for (const run of listRuns(db)) {
    if (!seen.has(run.id) && run.ended_at !== null && run.started_at !== null) {
      seen.add(run.id);
      const step = getPlanSteps(db, plan.id).find((s) => s.id === run.step_id);
      timed(
        `TIMING ${step?.key ?? run.step_id}: ${((run.ended_at - run.started_at) / 1000).toFixed(1)}s (${run.status})`,
      );
    }
  }
  if (status === "done" || status === "blocked" || status === "cancelled") break;
  await sleep(1000);
}

const finalStatus = mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status;
const runs = listRuns(db);
const total = (Date.now() - started) / 1000;
timed(
  `plan ${finalStatus}: ${runs.length} runs, ${new Set(runs.map((r) => r.session_id)).size} session(s), ${total.toFixed(1)}s wall`,
);
for (const file of [
  "src/store.ts",
  "src/server.ts",
  "src",
  "Dockerfile",
  "README.md",
  "docs/research.md",
  "scripts/smoke-container.sh",
]) {
  console.log(`  ${existsSync(join(projectDir, file)) ? "ok " : "MISSING "} hardurl/${file}`);
}
Bun.spawnSync(["docker", "rmi", "-f", "hardurl-test"], { stdout: "ignore", stderr: "ignore" });
rmSync(projectDir, { recursive: true, force: true });

if (finalStatus !== "done") {
  console.error("hard self run failed");
  process.exit(1);
}
console.log("hard project OK: six turns, one chat, researched, built, containerized, smoke tested, documented");
