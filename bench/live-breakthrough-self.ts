/**
 * The breakthrough phase, driven by Conductor in the CURRENT chat.
 *
 *   bun run bench/live-breakthrough-self.ts
 *
 * Role-based model routing with fallback, self-healing escalation,
 * deterministic replay, a soak test, and a plan template library. Each step is
 * injected only after the previous one passes `bunx tsc --noEmit && bun test`.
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
const PLAN_TIMEOUT_MS = 6 * 60 * 60_000;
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
  ownerId: `breakthrough-${stamp}`,
  workspaceRoot: cwd,
  config: {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true },
    daemon: { ...DEFAULT_CONFIG.daemon, maxConcurrent: 1, staleRunMs: 20 * 60_000 },
    prompt: { tokenBudget: 16_000, profile: "deliberate" },
  },
});
const workspace = mustExist(
  conductor.registerWorkspace({ name: "breakthrough", rootPath: cwd }),
  "conductor.registerWorkspace({ name:  breakthrough",
);
const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: threadId });
conductor.attachSession(session.id, "breakthrough");

const plan = conductor.createPlan({
  sessionId: session.id,
  title: "Conductor breakthrough phase",
  goal: "Make Conductor smarter under pressure: role-based model routing with fallback, escalation on block, deterministic replay, a soak test, and a plan template library.",
  steps: [
    {
      key: "routing",
      title: "role-based model routing with fallback",
      description:
        "Create src/routing.ts exporting type ModelRole = 'plan' | 'execute' | 'review', interface ModelCatalog { roles: Record<ModelRole, string[]> }, interface ModelHealth { isDown(model: string, now: number): boolean }, and resolveModel(catalog, role, health, now, requested?): { model: string | null; role: ModelRole; skippedModels: string[] } where requested wins if healthy, otherwise the first healthy candidate in the role list, otherwise null. Add migration v5 creating model_health(model TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, cooldown_until INTEGER, updated_at INTEGER NOT NULL). Add config models: { roles: { plan: [], execute: [], review: [] }, cooldownMs: 300000 }. Add Conductor methods recordModelFailure(model, now) and recordModelSuccess(model, now). In dispatchStep, infer the role (step key or title matching /plan|research|design|approach/i is 'plan', otherwise 'execute'), resolve the model, and if runtime.switchModel exists attempt each candidate in order, recording failures and auditing session.model_selected or session.model_failed. If there is no catalog, keep the current behavior (step.model or the session model). Write test/routing.test.ts covering role inference, a down model falling back to the next, the cooldown expiring, and no catalog.",
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "escalation",
      title: "self-healing escalation",
      description:
        "Add migration v6 adding steps.escalated_at INTEGER. Add config policy.escalation { enabled: false, extraAttempts: 1, role: 'plan' }. Add Conductor.escalateBlockedSteps(): for each blocked step in an active plan with escalation enabled and escalated_at NULL, set the step back to ready, add extraAttempts to max_attempts, set model to the first healthy model in the escalation role (or leave it), set escalated_at, audit 'step.escalated' and enqueue a notification. Call it from tick before dispatch, and never escalate the same step twice. Write test/escalation.test.ts: a step that fails verification escalates exactly once and gets an extra attempt on the plan model, and a second block does not escalate again.",
      dependsOn: ["routing"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "replay",
      title: "deterministic replay",
      description:
        "Create src/replay.ts with interface TapeEntry { seq: number; promptHash: string; prompt: string; eventType: string; payload: Record<string, unknown> } and class TapeRecorder which wraps a RuntimeAdapter, delegates every method, and records each sendPrompt (prompt and its hash) together with the events that runtime produces afterwards. Add class TapeReplayer which implements RuntimeAdapter from a TapeEntry[], emits the recorded events in order, and throws a ConductorError with code 'conflict' when a prompt's hash does not match the tape. Export saveTape(entries, path) and loadTape(path). Write test/replay.test.ts: record a three-step plan, replay it into a fresh database with the same plan definition, assert the same final plan and step statuses, and assert that a changed prompt fails loudly.",
      dependsOn: ["escalation"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "soak",
      title: "soak test",
      description:
        "Create bench/soak.ts: `bun run bench/soak.ts --minutes 60 --plans 50` runs Conductor against the fake runtime for the given duration, creating plans continuously, and prints every interval: process RSS, database page count and freelist count, outbox depth, running and uncertain runs, active leases and blocked steps. It must exit non-zero if the outbox never drains or a run stays running at the end. Add test/soak.test.ts with a fast version (at most 200 ticks over at least 20 plans) asserting: the outbox drains to zero, no run stays running, no lease stays active, and the database page count after cleanup is bounded (compare before and after and allow a small delta).",
      dependsOn: ["replay"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "templates",
      title: "plan template library",
      description:
        "Create src/templates.ts exporting type PlanTemplate = { name: string; title: string; goal: string; variables: string[]; steps: (vars: Record<string, string>) => StepInput[] } and PLAN_TEMPLATES with at least four templates: 'web-app', 'cli', 'data-migration' and 'bugfix'. Every template step needs acceptance criteria and the steps form a DAG. Export listTemplates() and instantiateTemplate(name, vars): { title: string; goal: string; steps: StepInput[] }, substituting {{variables}} in titles and descriptions and throwing on an unknown template or a isMissing variable. Add MCP tools conductor_template_list and conductor_plan_from_template, and CLI `plan new --template <name> --session <id> --var key=value`. Write test/templates.test.ts: every template validates with validatePlanSteps, variables are substituted, unknown templates and isMissing variables throw, and the MCP tool creates a plan.",
      dependsOn: ["soak"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
  ],
});

const submitted = conductor.submitPlan(plan.id);
if (submitted.approval) await conductor.decide(submitted.approval.id, "approved", "breakthrough");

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
  console.error("breakthrough self run failed");
  process.exit(1);
}
console.log("breakthrough phase OK: five improvements, one chat, each verified before the next");
