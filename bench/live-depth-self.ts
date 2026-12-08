/**
 * The depth phase, driven by Conductor in the CURRENT chat.
 *
 *   bun run bench/live-depth-self.ts
 *
 * Five steps that make the work deeper, each injected only after the previous
 * one passes `bunx tsc --noEmit && bun test`.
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
const PLAN_TIMEOUT_MS = 5 * 60 * 60_000;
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
  ownerId: `depth-${stamp}`,
  workspaceRoot: cwd,
  config: {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true },
    daemon: { ...DEFAULT_CONFIG.daemon, maxConcurrent: 1, staleRunMs: 20 * 60_000 },
    prompt: { tokenBudget: 16_000, profile: "deliberate" },
  },
});
const workspace = mustExist(
  conductor.registerWorkspace({ name: "depth", rootPath: cwd }),
  "conductor.registerWorkspace({ name:  depth , rootP",
);
const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: threadId });
conductor.attachSession(session.id, "depth");

const plan = conductor.createPlan({
  sessionId: session.id,
  title: "Conductor depth phase",
  goal: "Make Conductor demand stronger evidence: lint acceptance, gate plan completion, carry an approach, route models, and default to deliberate prompts.",
  steps: [
    {
      key: "acceptance-lint",
      title: "acceptance linter",
      description:
        "Create src/acceptance.ts exporting lintAcceptance(criteria: AcceptanceCriterion[]): { level: 'ok' | 'warn'; findings: { code: string; message: string; index?: number }[] }. Rules: (a) a command criterion whose shell segments contain grep but none start with a strong runner (bun, npm, node, docker, tsc, pytest, go, cargo, make, bash, sh) is code 'weak_command'; (b) a file criterion with none of exists, contains, sha256 is 'weak_file'; (c) no criteria is 'no_criteria'; (d) a plain command with a default exit check is fine. Add config policy.requireStrongAcceptance (default false): in Conductor.createPlan, when true, throw ConductorError invalid_input if any step has a warn finding or no criteria. Add MCP tool conductor_plan_lint taking { steps } and returning per-step findings, and CLI `plan lint --file <proposal>`. Write test/acceptance.test.ts covering every rule, the policy rejection, and a clean plan.",
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "final-gate",
      title: "plan-level final gate",
      description:
        "Add migration v3 adding plans.final_check_json TEXT and plans.final_check_status TEXT NOT NULL DEFAULT 'none' (none|pending|hasPassed|failed). Conductor.createPlan accepts finalCheck?: AcceptanceCriterion[]; store it and set the status to 'pending'. evaluatePlan must never mark a plan done while final_check_status = 'pending'. Add async Conductor.runFinalGates(): for each active plan whose steps are all done or cancelled and whose final_check_status = 'pending', run the criteria in the session workspace with runAcceptance; on pass set hasPassed and transition the plan to done; on fail set failed, block the plan and record the failure in audit_log. Call runFinalGates() from tick before dispatch. Add the finalCheck argument to MCP conductor_plan_create and CLI --final-check-file. Write test/final-gate.test.ts: a passing gate ends done, a failing gate blocks, no gate behaves as before, and a plan stays active while pending.",
      dependsOn: ["acceptance-lint"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "approach",
      title: "approach step",
      description:
        "Add a createPlan option requireApproach?: boolean (default from policy.requireApproach, default false). When true, prepend a step keyed '__approach' titled 'Write the approach' whose description asks for a short written approach and whose acceptance is [{ kind: 'file', path: '.conductor/approach.md', exists: true }], and add '__approach' to the dependsOn of every other step (keeping their isExisting dependencies). Mention the approach file in the plan document and in the prompt context of later steps as 'Approach file: .conductor/approach.md'. Add policy.requireApproach and expose requireApproach on the MCP conductor_plan_create tool. Write test/approach.test.ts: the approach step is first, every other step depends on it, nothing else dispatches before it is done, and the approach path appears in a later prompt.",
      dependsOn: ["final-gate"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "model-routing",
      title: "per-step model routing",
      description:
        "Add migration v4 adding steps.model TEXT. Add model?: string to StepInput and persist it. Add optional switchModel(sessionId: string, model: string): Promise<void> to RuntimeAdapter. Implement it in OpenCodeAdapter with POST /api/session/{sessionID}/model and in FakeRuntime (record switches in a public array). T3CodeAdapter does not implement it because the model is fixed per thread. In dispatchStep, before composing the prompt: if step.model and runtime.switchModel exists, call it and audit 'session.model_switched'; if step.model and there is no switchModel, audit 'session.model_unsupported' and continue with the thread model. Write test/model-routing.test.ts with a fake runtime that records switches: a step with a model switches, a step without does not, and an adapter without switchModel still dispatches.",
      dependsOn: ["approach"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
    {
      key: "deliberate-auto",
      title: "deliberate by default for code plans",
      description:
        "Allow prompt.profile to be 'auto' (make it the default): resolve per plan, where 'auto' is 'deliberate' when any step has a command acceptance criterion or a description matching /\\b(fix|implement|build|refactor|migrate|debug)\\b/i, otherwise 'concise'. An explicit 'concise' or 'deliberate' wins. Keep the isExisting deliberate prompt text. Write test/profile.test.ts covering auto-deliberate, auto-concise and explicit override.",
      dependsOn: ["model-routing"],
      acceptance: [{ kind: "command", command: CHECK }],
      maxAttempts: 4,
    },
  ],
});

const submitted = conductor.submitPlan(plan.id);
if (submitted.approval) await conductor.decide(submitted.approval.id, "approved", "depth");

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
  console.error("depth self run failed");
  process.exit(1);
}
console.log("depth phase OK: five improvements, one chat, each verified before the next");
