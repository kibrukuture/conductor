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
const PLAN_TIMEOUT_MS = 4 * 60 * 60_000;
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
  ownerId: `roadmap-${stamp}`,
  workspaceRoot: cwd,
  config: {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true },
    daemon: { ...DEFAULT_CONFIG.daemon, maxConcurrent: 1, staleRunMs: 20 * 60_000 },
    prompt: { tokenBudget: 16_000, profile: "deliberate" },
  },
});
const workspace = mustExist(
  conductor.registerWorkspace({ name: "roadmap", rootPath: cwd }),
  "conductor.registerWorkspace({ name:  roadmap , roo",
);
const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: threadId });
conductor.attachSession(session.id, "roadmap");

const plan = conductor.createPlan({
  sessionId: session.id,
  title: "Conductor roadmap build",
  goal: "Implement the roadmap in order, keeping the full suite green after every step: webhooks, planner, approval routing, metrics, event cursor, session re-materialization.",
  steps: [
    {
      key: "webhooks",
      title: "push webhooks for integrations",
      description:
        "Create src/webhooks.ts exporting verifySignature(secret, rawBody, signatureHeader), returning boolean with a constant-time comparison of an HMAC-SHA256 hex digest, and normalizeWebhook(integration, headers, rawBody, now), returning NormalizedEvent[] of type integration_task_created. Support linear (data.id, identifier, title, description, url, updatedAt), sentry (data.issue with id, title, culprit, permalink, firstSeen), slack (url_verification challenge is reported through a 'challenge' field in the result, and event_callback with event.text, event.ts, event.channel), github (issue or pull_request with number, title, body, html_url, updated_at) and notion (page id, last_edited_time, url, title from properties). Every event has a stable dedupe key and normalized task fields. Add POST /webhooks/:integration to src/http.ts: it reads the raw body, verifies X-Hub-Signature-256 for github, X-Slack-Signature for slack, or the configured per-integration secret header, bypasses the bearer token, and returns 401 on a bad signature. Write test/webhooks.test.ts covering each provider, a duplicate delivery creating one task, and a bad signature.",
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "planner",
      title: "planner: goal to DAG",
      description:
        "Create src/planner.ts exporting parsePlanProposal(text) that extracts the first fenced ```json block shaped {title, goal, steps:[{key,title,description,acceptance,dependsOn?}]}, validateProposal(proposal) that rejects an empty title or goal, duplicate or empty keys, unknown dependencies, cycles, and a step with no acceptance criteria, and createDraftPlan(conductor, sessionId, proposal) that stores a draft plan and records the proposal in plan_versions. Add MCP tool conductor_plan_propose and CLI `plan propose --session <id> --file <path>`. Write test/planner.test.ts covering a valid proposal, a cycle, a isMissing acceptance, duplicate keys, and malformed JSON.",
      dependsOn: ["webhooks"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "notify",
      title: "approval routing to Slack and T3",
      description:
        "Create src/notify.ts with interface Notifier { id: string; send(message: { title: string; body: string; approvalId: string; url?: string }): Promise<void> } and implementations CliNotifier (JSON line to stderr), HttpNotifier (POST JSON with an optional bearer token, throwing on a non-2xx) and T3Notifier (calls McpToolClient t3_thread_send with a rendered message). Conductor takes notifiers in its options and calls them when an approval is created, logging and continuing on failure. Config approvals.channels selects cli, http or t3. Write test/notify.test.ts with a mock fetch and a mock MCP client, asserting delivery, payload shape, and that a throwing notifier does not prevent the approval row from being created.",
      dependsOn: ["planner"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "metrics",
      title: "metrics export",
      description:
        "Create src/metrics.ts with interface Metrics { increment(name: string, tags?: Record<string,string>): void; gauge(name: string, value: number, tags?: Record<string,string>): void; snapshot(): { counters: Record<string, number>; gauges: Record<string, number> } }, an InMemoryMetrics implementation, and HttpMetricsExporter that batches the snapshot and POSTs { event, properties, timestamp } arrays to a configured endpoint with an API key header, never throwing from flush. Conductor records runs_started, runs_succeeded, runs_failed, runs_uncertain, steps_dispatched, verifications_failed and approvals_pending. Add config metrics { enabled, endpoint, apiKey, flushMs }. Write test/metrics.test.ts against a mock Bun.serve endpoint asserting the payload and that an export failure is swallowed.",
      dependsOn: ["notify"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "cursor",
      title: "persist the runtime event cursor",
      description:
        "Persist the runtime event cursor so a restart resumes the stream. Add Conductor.startEventStream(): read the cursor from integration_cursors (integration = `runtime:<runtime id>`), pass it to runtime.subscribeEvents(cursor), and after each event is durably ingested save its sourceEventId as the cursor. Keep the isExisting reconnect-with-backoff behavior and the stopEventStream method. Write test/event-cursor.test.ts with a streaming fake runtime that records the cursor it receives, emits events with ids e1..e3, and resumes from the saved cursor after a simulated reconnect; assert every event is ingested once.",
      dependsOn: ["metrics"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "rematerialize",
      title: "session re-materialization",
      description:
        "Add optional createSession(workspace: WorkspaceRef, seed?: { title?: string; message?: string }): Promise<RuntimeSession> to RuntimeAdapter and implement it for FakeRuntime, T3CodeAdapter (t3_thread_launch with the given message and the configured model) and OpenCodeAdapter (POST /api/session, then send the seed prompt). Add policy.rematerializeSession (default false). In Conductor.recover(), for each active plan whose session is attached and whose runtime.getSession(runtime_session_id) throws a not_found error: when the policy is enabled, create a replacement runtime session, point the sessions row at it (keeping the same conductor session id), move the lease, record an audit entry and leave the plan active; when disabled, pause the plan with a reason. Never replace a live session. Write test/rematerialize.test.ts covering enabled, disabled and live.",
      dependsOn: ["cursor"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
  ],
});

const submitted = conductor.submitPlan(plan.id);
if (submitted.approval) await conductor.decide(submitted.approval.id, "approved", "roadmap");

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
  console.error("roadmap self run failed");
  process.exit(1);
}
console.log("roadmap OK: six features, one chat, each verified before the next");
