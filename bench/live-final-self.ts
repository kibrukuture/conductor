/**
 * The final phase: nine features, driven by Conductor in the CURRENT chat.
 *
 *   bun run bench/live-final-self.ts
 *
 * Each step is injected only after the previous one passes
 * `bunx tsc --noEmit && bun test`.
 */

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
const PLAN_TIMEOUT_MS = 8 * 60 * 60_000;
const CHECK = "bunx tsc --noEmit && bun test";
const stamp = Date.now();
const timed = (what: string) => console.log(`[${new Date().toISOString()}] ${what}`);

const client = new McpHttpClient({ url: MCP_URL, oauth: new OAuthClient(MCP_URL) });
const adapter = new T3CodeAdapter(client, {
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

const db = openDatabase(":memory:");
const conductor = new Conductor({
  db,
  runtime: adapter,
  ownerId: `final-${stamp}`,
  workspaceRoot: cwd,
  config: {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true },
    daemon: { ...DEFAULT_CONFIG.daemon, maxConcurrent: 1, staleRunMs: 20 * 60_000 },
    prompt: { tokenBudget: 16_000, profile: "deliberate" },
    budgets: { workspace: { maxTokens: 500_000_000, maxMinutes: 1_000_000, maxAttempts: 500, maxConcurrent: 1 } },
  },
});
const workspace = mustExist(
  conductor.registerWorkspace({ name: "final", rootPath: cwd }),
  "conductor.registerWorkspace({ name:  final , rootP",
);
const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: threadId });
conductor.attachSession(session.id, "final");

const plan = conductor.createPlan({
  sessionId: session.id,
  title: "Conductor final phase",
  goal: "Close the remaining gaps: agent planning turns, task-to-plan automation, Slack approvals, cost accounting, context pressure, multi-runtime routing, 24/7 hardening, integration write-back and OTel traces.",
  steps: [
    {
      key: "planning-turn",
      title: "planning turn",
      description:
        "Add migration v7 creating planning_requests(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, goal TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','draft_created','failed','cancelled')), plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL, run_id TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL). Add Conductor.proposePlan(input: { sessionId, goal, taskId?, author? }): { requestId, promptHash } that composes a planning prompt (ask for one fenced json block {title, goal, steps:[{key,title,description,acceptance,dependsOn?}]} with acceptance criteria per step and a DAG), sends it with idempotencyKey = requestId through the runtime, and records the request row. Extend the turn_completed event handler: if the run's idempotency key matches a pending planning request, parse the event summary with parsePlanProposal, validate it, create the draft plan, set the request to draft_created with the plan id, and on a parse error set it to failed with the error. Add MCP tool conductor_plan_propose_turn { sessionId, goal } and CLI `plan turn --session <id> --goal <text>`. Write test/planning-turn.test.ts with the fake runtime: a valid fenced reply creates a draft, a malformed reply marks the request failed and creates nothing, and no reply leaves it pending.",
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "task-to-plan",
      title: "task to plan automation",
      description:
        "Add config policy.autoPlanFromTasks (default false). Add Conductor.planNewTasks(): when enabled, for each task with status 'new' that has no planning request, call proposePlan with the task title and body as the goal, link the planning request to the task id, and when the draft is created set the task to 'planned' with the plan id and enqueue a notification. Call planNewTasks() from tick before dispatch. Never create a second request for one task, enforced by a unique index on planning_requests(task_id) WHERE task_id IS NOT NULL (add it in migration v7 or v8). Write test/task-to-plan.test.ts: a new Linear task becomes a planning request, the agent reply creates a draft plan, the task becomes planned, a second task event does not create a second request, and the policy off does nothing.",
      dependsOn: ["planning-turn"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "slack-approvals",
      title: "approve from Slack",
      description:
        "Add a Slack approval notifier that posts Block Kit buttons (action ids conductor_approve and conductor_deny, value = approval id) through the Slack chat.postMessage API, and an interactive endpoint POST /webhooks/slack/interactive in src/http.ts that verifies X-Slack-Signature over `v0:<timestamp>:<raw body>` with the five minute freshness rule, parses the urlencoded `payload` JSON, and for each action calls the approval broker (approved or denied, decidedBy = payload.user.username, reason 'slack'). Respond 200 with an empty JSON body and 401 on a bad signature. Add config approvals.slackInteractive (boolean, default false). Write test/slack-approvals.test.ts with a mock fetch: the notifier sends the expected blocks, a signed interactive payload approves the approval, a bad signature is a 401, and an unknown approval id is reported without throwing.",
      dependsOn: ["task-to-plan"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "cost-accounting",
      title: "cost accounting and price-aware routing",
      description:
        "Add config models.prices: Record<string, { inputPerMTok: number; outputPerMTok: number }> (empty by default) and policy.preferCheapExecution (default false). Add a helper modelCost(model, usage, prices) that reads usage { input, output } (falling back to { inputTokens, outputTokens } and to 0) and returns a dollar cost. When a run finishes with token usage and the step's model has a price, write a budget_ledger row with the cost and add the tokens to budgets.used_tokens for the day scope. When preferCheapExecution is on, resolveModel for the execute role sorts healthy candidates by estimated cost (cheapest first) while plan and review keep their order. Write test/cost.test.ts: pricing math, a ledger row after a run, and the cheapest execute model being chosen while plan keeps the frontier one.",
      dependsOn: ["slack-approvals"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "context-pressure",
      title: "context pressure awareness",
      description:
        "Add optional contextUsage(sessionId: string): Promise<{ tokens: number; limit?: number } | null> to RuntimeAdapter. Implement it in OpenCodeAdapter with GET /api/session/{sessionID}/context (read tokens from the response best effort) and in FakeRuntime from a settable map. Add config continuation.contextPressureRatio (default 0.8) and migration v8 adding sessions.force_handoff_at INTEGER. In tick, for each attached session with an active plan, read the usage and when tokens / limit >= the ratio set force_handoff_at and audit 'session.context_pressure'. In dispatchStep, treat force_handoff_at as a handoff reason and clear it after the handoff is sent. Write test/context-pressure.test.ts: high usage forces a handoff on the next prompt, low usage does not, a runtime without contextUsage is a no-op, and the flag clears after the handoff.",
      dependsOn: ["cost-accounting"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "multi-runtime",
      title: "multi-runtime routing",
      description:
        "Add migration v9 adding steps.runtime TEXT and StepInput.runtime?: string. Add ConductorOptions.runtimes?: Record<string, RuntimeAdapter> and keep `runtime` as the default. In dispatchStep, select the adapter for the step (step.runtime, else the session's runtime name, else the default) and use it for the busy check, sendPrompt and model switch. In the event handlers, resolve the session by the event source against that adapter's id as today. Add MCP conductor_plan_create steps passthrough (already generic) and document the runtime field in docs/conductor/01-usage.md. Write test/multi-runtime.test.ts: a plan with one step on runtime A and one on runtime B dispatches each prompt to the matching fake runtime, both in the same Conductor, and an unknown runtime blocks the step with a reason.",
      dependsOn: ["context-pressure"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "hardening",
      title: "24/7 hardening",
      description:
        "Add src/logging.ts with a RotatingFileWriter (max bytes and files to keep, appends JSON lines, rotates to .1, .2) and a createRotatingLogger(path, options) implementing the Logger interface. Add config logging.file?: string, logging.maxBytes (default 10 MiB) and logging.keep (default 5). In the daemon CLI, use the rotating logger when logging.file is set. Add a disk guard: config daemon.minFreeBytes (default 100 MiB), checked in dispatchReadySteps with statfsSync; when free space is below it, skip dispatch, audit 'daemon.disk_low' once per minute and return 0. Write test/hardening.test.ts: rotation happens at the size limit and keeps N files, log lines are valid JSON, and the disk guard blocks dispatch when minFreeBytes is impossibly high and allows it when 0.",
      dependsOn: ["multi-runtime"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "write-back",
      title: "integration write-back",
      description:
        "Extend the Integration interface with optional report(input: { title: string; body: string; url?: string }): Promise<void>. Implement it for LinearIntegration (GraphQL commentCreate on the task's issue when a source id is known) and GitHubIntegration (POST /repos/{owner}/{repo}/issues/{number}/comments). In Conductor, when a plan that came from a task reaches done or blocked, call the matching integration's report with the plan title, status and a short step summary, storing the integration id on the task (use tasks.source). Add config integrations.<id>.writeBack (default false). Write test/write-back.test.ts with mock fetch: the Linear mutation is sent with the right issue id, the GitHub comment is posted, write-back disabled sends nothing, and a failing write-back does not change the plan status.",
      dependsOn: ["hardening"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "otel",
      title: "OpenTelemetry traces",
      description:
        "Add src/tracing.ts with interface Tracer { startSpan(name: string, attributes?: Record<string, string | number>): { end(status?: 'ok' | 'error', extra?: Record<string, string | number>): void } } and an OTLP JSON exporter, HttpSpanExporter, that batches spans as { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue } }] }, scopeSpans: [{ scope: { name: 'conductor' }, spans: [{ traceId, spanId, name, kind: 1, startTimeUnixNano, endTimeUnixNano, attributes: [{ key, value }], status: { code } }] }] }] } and POSTs them to a configured endpoint with an optional api key, never throwing. Add config tracing { enabled, endpoint, apiKey, serviceName }. Conductor takes a tracer and wraps each dispatch and verification in a span with plan, step and run attributes and an ok or error status. Write test/tracing.test.ts against a mock Bun.serve endpoint: a dispatched and verified step produces two spans with the expected names and attributes, the OTLP shape is valid JSON with hex ids, and an export failure is swallowed.",
      dependsOn: ["write-back"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
  ],
});

const submitted = conductor.submitPlan(plan.id);
if (submitted.approval) await conductor.decide(submitted.approval.id, "approved", "final");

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
timed(
  `plan ${finalStatus}: ${runs.length} runs, ${new Set(runs.map((r) => r.session_id)).size} session(s), ${((Date.now() - started) / 1000).toFixed(1)}s wall`,
);
if (finalStatus !== "done") {
  console.error("final self run failed");
  process.exit(1);
}
console.log("final phase OK: nine improvements, one chat, each verified before the next");
