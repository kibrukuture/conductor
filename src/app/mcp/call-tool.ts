import { resolve } from "node:path";
import { lintStepAcceptance } from "#src/agent/acceptance.ts";
import { createDraftPlan, parsePlanProposal } from "#src/agent/planner.ts";
import { instantiateTemplate, listTemplates } from "#src/agent/templates.ts";
import { deletePlanHard } from "#src/app/board-actions.ts";
import { startHttpServer } from "#src/app/http.ts";
import {
  acceptanceArg,
  lintStepsArg,
  mountsArg,
  oneOfArg,
  proposalArg,
  stepInputsArg,
  stringArg,
  stringRecordArg,
} from "#src/app/mcp/args.ts";
import { listApprovals } from "#src/capabilities/approvals/index.ts";
import { FACT_SCOPE_LIST, listFacts, publishFact } from "#src/capabilities/facts/index.ts";
import { getPlan, getPlanSteps, getStep, listPlans } from "#src/capabilities/plans/index.ts";
import { repair, repairActionOf, repairEntityOf } from "#src/capabilities/repairs/index.ts";
import { getSession, listSessions } from "#src/capabilities/sessions/index.ts";
import {
  advanceStewardState,
  deferStewardPlan,
  listStewardDecisions,
  setStewardPaused,
  stewardStatus,
  undeferStewardPlan,
} from "#src/capabilities/steward/index.ts";
import { repairLegacyUnverified } from "#src/capabilities/truth/index.ts";
import { blockStep, getWorkspace, listBudgets, listTasks, upsertTask } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import { materializeManifest } from "#src/runtime/runtime.ts";
import { ConductorError, parseJson, textOf, unknownList } from "#src/shared/core.ts";
import { checkedRow, idRowSchema } from "#src/shared/schema.ts";

const TASK_STATUSES = ["new", "planned", "in_progress", "done", "dropped"] as const;
const PLAN_STATUSES = ["draft", "awaiting_approval", "active", "paused", "blocked", "done", "cancelled"] as const;
const statusServers = new WeakMap<Conductor, ReturnType<typeof startHttpServer>>();
const APPROVAL_STATUSES = ["pending", "approved", "denied", "expired", "cancelled"] as const;

export function resolveWorkspaceId(conductor: Conductor, args: Record<string, unknown>): string {
  if (args["workspaceId"]) return textOf(args["workspaceId"]);
  if (args["sessionId"]) {
    const session = getSession(conductor.db, textOf(args["sessionId"]));
    if (session) return session.workspace_id;
  }
  const first = checkedRow(
    idRowSchema,
    conductor.db.query("SELECT id FROM workspaces ORDER BY created_at LIMIT 1").get(),
  );
  if (!first) throw new ConductorError("invalid_input", "no workspace exists");
  return first.id;
}

export async function callTool(conductor: Conductor, name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "conductor_status_card": {
      const action = textOf(args["action"]);
      if (action !== "start" && action !== "stop" && action !== "status") {
        throw new ConductorError("invalid_input", "status card action must be start, stop or status");
      }
      const existing = statusServers.get(conductor);
      const url = (server: ReturnType<typeof startHttpServer>) => `http://127.0.0.1:${server.port}/status-card`;
      if (action === "status") return existing ? { running: true, url: url(existing) } : { running: false };
      if (action === "stop") {
        if (existing) {
          await existing.stop(true);
          statusServers.delete(conductor);
        }
        return { running: false };
      }
      if (existing) return { running: true, url: url(existing) };
      const requested = args["port"];
      const port = typeof requested === "number" ? requested : 0;
      const server = startHttpServer(conductor, { token: crypto.randomUUID(), port });
      statusServers.set(conductor, server);
      return { running: true, url: url(server), port: server.port };
    }
    case "conductor_fact_publish": {
      const scope = oneOfArg(args, "scope", FACT_SCOPE_LIST);
      if (!scope) throw new ConductorError("invalid_input", "scope must be node, cohort, tree or global");
      const evidence = Array.isArray(args["evidence"]) ? args["evidence"] : [];
      return publishFact(conductor.db, {
        author: textOf(args["author"]),
        scope,
        subject: textOf(args["subject"]),
        claim: textOf(args["claim"]),
        evidence,
        confidence: typeof args["confidence"] === "number" ? args["confidence"] : undefined,
        version: typeof args["version"] === "number" ? args["version"] : undefined,
        supersedes: typeof args["supersedes"] === "string" ? args["supersedes"] : undefined,
        now: conductor.now,
      });
    }
    case "conductor_fact_list":
      return listFacts(conductor.db, {
        scope: oneOfArg(args, "scope", FACT_SCOPE_LIST),
        subject: typeof args["subject"] === "string" ? args["subject"] : undefined,
      });
    case "conductor_status":
      return conductor.status();
    case "conductor_steward_status": {
      const workspaceId = resolveWorkspaceId(conductor, args);
      return stewardStatus(conductor.db, workspaceId, conductor.clock.now());
    }
    case "conductor_steward_run": {
      const workspaceId = resolveWorkspaceId(conductor, args);
      const advanced = await advanceStewardState(conductor);
      return { advanced, decision: listStewardDecisions(conductor.db, workspaceId, 1)[0] ?? null };
    }
    case "conductor_steward_pause": {
      const workspaceId = resolveWorkspaceId(conductor, args);
      setStewardPaused(conductor.db, workspaceId, true, conductor.clock.now());
      return stewardStatus(conductor.db, workspaceId, conductor.clock.now());
    }
    case "conductor_steward_resume": {
      const workspaceId = resolveWorkspaceId(conductor, args);
      setStewardPaused(conductor.db, workspaceId, false, conductor.clock.now());
      return stewardStatus(conductor.db, workspaceId, conductor.clock.now());
    }
    case "conductor_steward_history": {
      const limit = args["limit"] === undefined ? 50 : Number(args["limit"]);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        throw new ConductorError("invalid_input", "history limit must be between 1 and 50");
      }
      const workspaceId = resolveWorkspaceId(conductor, args);
      return listStewardDecisions(conductor.db, workspaceId, limit);
    }
    case "conductor_repair_legacy":
      return repairLegacyUnverified(conductor.db, { apply: args["apply"] === true, now: conductor.clock.now() });
    case "conductor_memory_add": {
      const workspaceId = resolveWorkspaceId(conductor, args);
      return conductor.remember({
        workspaceId,
        planId: args["planId"] ? textOf(args["planId"]) : undefined,
        kind: textOf(args["kind"] ?? "note"),
        text: textOf(args["text"]),
        tags: Array.isArray(args["tags"]) ? args["tags"].map(String) : undefined,
      });
    }
    case "conductor_memory_search": {
      const workspaceId = resolveWorkspaceId(conductor, args);
      return conductor.recall(textOf(args["query"]), {
        workspaceId,
        limit: args["limit"] ? Number(args["limit"]) : undefined,
      });
    }
    case "conductor_runs_list":
      return conductor.recentRuns(args["limit"] ? Number(args["limit"]) : undefined);
    case "conductor_events_recent":
      return conductor.recentEvents(args["limit"] ? Number(args["limit"]) : undefined);
    case "conductor_metrics_get":
      return conductor.metricsSnapshot();
    case "conductor_t3_login": {
      const mcpUrl = textOf(args["mcpUrl"] ?? conductor.config.runtime.t3code?.mcpUrl ?? "");
      if (!mcpUrl) throw new ConductorError("invalid_input", "no T3 MCP URL is configured");
      return conductor.startT3Login({ mcpUrl, timeoutMs: 15_000 });
    }
    case "conductor_manifest_materialize": {
      const workspaceId = resolveWorkspaceId(conductor, args);
      const workspace = getWorkspace(conductor.db, workspaceId);
      if (!workspace) throw new ConductorError("not_found", `workspace ${workspaceId}`);
      const baseDir = args["baseDir"] ? resolve(workspace.root_path, textOf(args["baseDir"])) : workspace.root_path;
      return materializeManifest(
        {
          rootPath: textOf(args["rootPath"]),
          files: Array.isArray(args["files"]) ? args["files"].map(String) : undefined,
          env: stringRecordArg(args, "env"),
          mounts: mountsArg(args, "mounts"),
        },
        baseDir,
      );
    }
    case "conductor_search":
      return conductor.search(textOf(args["query"]), {
        kind: args["kind"] ? textOf(args["kind"]) : undefined,
        limit: args["limit"] ? Number(args["limit"]) : undefined,
      });
    case "conductor_sessions_list":
      return listSessions(conductor.db, stringArg(args, "workspaceId")).map((s) => ({
        ...s,
        classification_reasons: unknownList(parseJson(s.classification_reasons_json)),
      }));
    case "conductor_session_get": {
      const session = getSession(conductor.db, textOf(args["sessionId"]));
      if (!session) throw new ConductorError("not_found", `session ${textOf(args["sessionId"])}`);
      const plans = conductor.listPlans().filter((p) => p.session_id === session.id);
      return { session, reasons: unknownList(parseJson(session.classification_reasons_json)), plans };
    }
    case "conductor_classify":
      return conductor.classifyRequest(textOf(args["request"]), {
        mode: oneOfArg(args, "mode", ["off", "auto", "on"]),
      });
    case "conductor_plan_create":
      return conductor.createPlan({
        sessionId: textOf(args["sessionId"]),
        title: textOf(args["title"]),
        goal: textOf(args["goal"]),
        steps: stepInputsArg(args, "steps") ?? [],
        finalCheck: acceptanceArg(args, "finalCheck"),
        requireApproach: args["requireApproach"] === true,
        author: args["author"] ? textOf(args["author"]) : "mcp",
      });
    case "conductor_plan_delete":
      return deletePlanHard(conductor, textOf(args["planId"]), textOf(args["confirmTitle"]));
    case "conductor_plan_abandon":
      return conductor.abandonPlan(textOf(args["planId"]), args["reason"] ? textOf(args["reason"]) : undefined);
    case "conductor_plan_pause":
      return conductor.pausePlan(textOf(args["planId"]));
    case "conductor_plan_resume":
      return conductor.resumePlan(textOf(args["planId"]));
    case "conductor_plan_list":
      return listPlans(conductor.db, oneOfArg(args, "status", PLAN_STATUSES));
    case "conductor_budget_set": {
      const number = (raw: unknown) => (typeof raw === "number" ? raw : undefined);
      return conductor.setBudget({
        scope: oneOfArg(args, "scope", ["day", "workspace", "plan"]),
        scopeId: args["scopeId"] ? textOf(args["scopeId"]) : undefined,
        period: args["period"] ? textOf(args["period"]) : undefined,
        attempts: number(args["attempts"]),
        tokens: number(args["tokens"]),
        minutes: number(args["minutes"]),
        concurrent: number(args["concurrent"]),
        reason: textOf(args["reason"]),
        approvalToken: args["approvalToken"] ? textOf(args["approvalToken"]) : undefined,
      });
    }
    case "conductor_resume":
      conductor.resume("mcp");
      return { resumed: true };
    case "conductor_tick":
      return conductor.tick();
    case "conductor_doctor": {
      const { doctor } = await import("#src/app/cli/setup.ts");
      return doctor({
        conductor,
        config: conductor.config,
        db: conductor.db,
        out: () => undefined,
        err: () => undefined,
      });
    }
    case "conductor_compaction_stats":
      return conductor.compactionStats(args["days"] ? Number(args["days"]) : undefined);
    case "conductor_repair": {
      const entity = repairEntityOf(textOf(args["entity"]));
      const action = repairActionOf(textOf(args["action"]));
      if (!entity || !action) {
        throw new ConductorError("invalid_input", "repair needs a known entity and action");
      }
      return repair(
        { db: conductor.db, now: conductor.now },
        {
          entity,
          entityId: textOf(args["entityId"]),
          action,
          actor: "mcp",
          reason: textOf(args["reason"]),
        },
      );
    }
    case "conductor_selfcheck": {
      const { selfCheck } = await import("#src/telemetry/selfcheck.ts");
      return selfCheck(conductor, { fix: args["fix"] !== false });
    }
    case "conductor_why":
      return conductor.explainStep(textOf(args["key"]), args["planId"] ? textOf(args["planId"]) : undefined);
    case "conductor_session_create": {
      const session = conductor.ensureSession({
        workspaceId: resolveWorkspaceId(conductor, args),
        runtime: args["runtime"] ? textOf(args["runtime"]) : conductor.runtime.id,
        runtimeSessionId: textOf(args["runtimeSessionId"]),
      });
      if (args["attach"] === true) conductor.attachSession(session.id, "mcp");
      return session;
    }
    case "conductor_session_attach":
      conductor.attachSession(textOf(args["sessionId"]), "mcp");
      return { attached: true };
    case "conductor_session_detach":
      conductor.detachSession(textOf(args["sessionId"]), "mcp");
      return { detached: true };
    case "conductor_steward_defer": {
      const reason = textOf(args["reason"]).trim();
      if (!reason) throw new ConductorError("invalid_input", "a deferral needs a reason");
      return deferStewardPlan(
        conductor.db,
        resolveWorkspaceId(conductor, args),
        textOf(args["planId"]),
        "mcp",
        reason,
        conductor.now,
      );
    }
    case "conductor_steward_undefer":
      return {
        planId: textOf(args["planId"]),
        undeferred: undeferStewardPlan(conductor.db, resolveWorkspaceId(conductor, args), textOf(args["planId"])),
      };
    case "conductor_plan_priority": {
      const priority = Number(args["priority"]);
      if (!Number.isFinite(priority)) throw new ConductorError("invalid_input", "priority needs a number");
      return conductor.setPlanPriority(
        textOf(args["planId"]),
        priority,
        args["reason"] ? textOf(args["reason"]) : null,
      );
    }
    case "conductor_plan_propose_turn":
      return conductor.proposePlan({ sessionId: textOf(args["sessionId"]), goal: textOf(args["goal"]) });
    case "conductor_model_switch": {
      await conductor.switchSessionModel(textOf(args["sessionId"]), {
        model: textOf(args["model"]),
        provider: args["provider"] ? textOf(args["provider"]) : undefined,
        instanceId: args["instanceId"] ? textOf(args["instanceId"]) : undefined,
        variant: args["variant"] ? textOf(args["variant"]) : undefined,
      });
      return { switched: true, sessionId: args["sessionId"], model: args["model"], variant: args["variant"] ?? null };
    }
    case "conductor_models_get":
      return conductor.modelCatalogWithLive();
    case "conductor_models_catalog":
      return conductor.modelCatalogWithLive();
    case "conductor_models_validate":
      return conductor.validateModel(
        textOf(args["model"]),
        args["variant"] === undefined ? undefined : textOf(args["variant"]),
      );
    case "conductor_models_set": {
      const role = args["role"] === undefined ? undefined : textOf(args["role"]);
      if (role && !["plan", "execute", "review"].includes(role)) {
        throw new ConductorError("invalid_input", `unknown role: ${role}`);
      }
      if (args["models"] !== undefined && !Array.isArray(args["models"])) {
        throw new ConductorError("invalid_input", "models must be an array");
      }
      const models = Array.isArray(args["models"]) ? args["models"].map(String) : undefined;
      if (role && (!models || models.length === 0)) {
        throw new ConductorError("invalid_input", "models must be a non-empty array");
      }
      return conductor.setModels({
        role: oneOfArg(args, "role", ["plan", "execute", "review"]),
        models,
        runtimeModel: args["runtimeModel"] === undefined ? undefined : textOf(args["runtimeModel"]),
        allowSubq: args["allowSubq"] === true,
        actor: args["actor"] === undefined ? undefined : textOf(args["actor"]),
        approvalToken: args["approvalToken"] === undefined ? undefined : textOf(args["approvalToken"]),
      });
    }
    case "conductor_template_list":
      return listTemplates();
    case "conductor_plan_from_template": {
      const vars = stringRecordArg(args, "vars") ?? {};
      const template = instantiateTemplate(textOf(args["template"]), vars);
      return conductor.createPlan({
        sessionId: textOf(args["sessionId"]),
        title: template.title,
        goal: template.goal,
        steps: template.steps,
        author: "template",
      });
    }
    case "conductor_plan_lint": {
      const steps = lintStepsArg(args, "steps");
      const strong = conductor.config.policy.requireStrongAcceptance;
      return steps.map((step) => {
        const lint = lintStepAcceptance(
          { description: `${step.key ?? ""} ${step.description ?? ""}`, acceptance: step.acceptance },
          { requireNegative: strong },
        );
        return { key: step.key ?? null, ok: lint.level === "ok", ...lint };
      });
    }
    case "conductor_plan_propose": {
      const sessionId = textOf(args["sessionId"] ?? "");
      const proposal = proposalArg(args, "proposal") ?? parsePlanProposal(textOf(args["text"] ?? ""));
      return createDraftPlan(conductor.db, (input) => conductor.createPlan(input), sessionId, proposal);
    }
    case "conductor_plan_get": {
      const plan = getPlan(conductor.db, textOf(args["planId"]));
      if (!plan) throw new ConductorError("not_found", `plan ${textOf(args["planId"])}`);
      return { plan, steps: getPlanSteps(conductor.db, plan.id) };
    }
    case "conductor_plan_update": {
      conductor.requireDestructiveToken(stringArg(args, "approvalToken"), ["destructive_action"], {
        planId: textOf(args["planId"]),
        payload: { action: "plan_update", planId: args["planId"] },
      });
      return conductor.updatePlan(
        textOf(args["planId"]),
        {
          title: stringArg(args, "title"),
          goal: stringArg(args, "goal"),
          steps: stepInputsArg(args, "steps") ?? [],
        },
        args["actor"] ? textOf(args["actor"]) : "mcp",
      );
    }
    case "conductor_plan_cancel":
      return conductor.cancelPlan(
        textOf(args["planId"]),
        args["reason"] ? textOf(args["reason"]) : "cancelled via mcp",
      );
    case "conductor_plan_approve":
      return conductor.approvePlan(
        textOf(args["planId"]),
        textOf(args["decidedBy"] ?? "mcp"),
        stringArg(args, "reason"),
      );
    case "conductor_next_step": {
      const plans = args["planId"] ? [getPlan(conductor.db, textOf(args["planId"]))] : conductor.listPlans();
      for (const plan of plans) {
        if (!plan) continue;
        const step = getPlanSteps(conductor.db, plan.id).find((s) => s.status === "ready" || s.status === "repairing");
        if (step) return step;
      }
      return null;
    }
    case "conductor_step_start":
      return { started: await conductor.startStep(textOf(args["stepId"])) };
    case "conductor_step_done": {
      const step = getStep(conductor.db, textOf(args["stepId"]));
      if (!step) throw new ConductorError("not_found", `step ${textOf(args["stepId"])}`);
      conductor.requireDestructiveToken(stringArg(args, "approvalToken"), ["destructive_action"], {
        planId: step.plan_id,
        stepId: step.id,
        payload: { action: "step_done", stepId: step.id },
      });
      const commit = stringArg(args, "commit");
      return repair(
        { db: conductor.db, now: conductor.clock.now() },
        {
          entity: "step",
          entityId: step.id,
          action: "complete",
          actor: "mcp",
          reason: stringArg(args, "reason") ?? "",
          evidence: {
            ...(commit ? { commit } : {}),
            ...(args["noCommit"] === true ? { no_commit: true } : {}),
          },
        },
      );
    }
    case "conductor_step_block": {
      const step = getStep(conductor.db, textOf(args["stepId"]));
      if (!step) throw new ConductorError("not_found", `step ${textOf(args["stepId"])}`);
      conductor.requireDestructiveToken(stringArg(args, "approvalToken"), ["destructive_action"], {
        planId: step.plan_id,
        stepId: step.id,
        payload: { action: "step_block", stepId: step.id, reason: args["reason"] },
      });
      return blockStep(conductor.db, step.id, conductor.clock.now(), stringArg(args, "reason"));
    }
    case "conductor_task_create":
      return upsertTask(conductor.db, {
        source: "manual",
        sourceId: textOf(args["sourceId"] ?? crypto.randomUUID()),
        title: textOf(args["title"]),
        body: stringArg(args, "body"),
        url: stringArg(args, "url"),
        priority: Number(args["priority"] ?? 0),
        dedupeKey: textOf(args["dedupeKey"] ?? `manual:${crypto.randomUUID()}`),
        now: conductor.clock.now(),
      }).task;
    case "conductor_task_list":
      return listTasks(conductor.db, oneOfArg(args, "status", TASK_STATUSES));
    case "conductor_approval_list":
      return listApprovals(conductor.db, oneOfArg(args, "status", APPROVAL_STATUSES));
    case "conductor_approve": {
      const approvalId = textOf(args["approvalId"]);
      const approval = listApprovals(conductor.db).find((a) => a.id === approvalId);
      if (!approval) throw new ConductorError("not_found", `approval ${approvalId}`);
      if (approval.kind === "merge_approval" || approval.kind === "destructive_action") {
        const token = typeof args["approvalToken"] === "string" ? args["approvalToken"] : "";
        if (!token) throw new ConductorError("approval_required", "this approval requires an approval token");
        const tokenRow = conductor.consumeApprovalToken(token, [approval.kind]);
        if (tokenRow.id !== approvalId) {
          throw new ConductorError("policy_denied", "the approval token belongs to a different approval");
        }
      }
      return conductor.decide(approvalId, "approved", textOf(args["decidedBy"] ?? "mcp"), stringArg(args, "reason"));
    }
    case "conductor_deny":
      return conductor.decide(
        textOf(args["approvalId"]),
        "denied",
        textOf(args["decidedBy"] ?? "mcp"),
        stringArg(args, "reason"),
      );
    case "conductor_budget_get":
      return listBudgets(conductor.db);
    case "conductor_stop":
      conductor.requireDestructiveToken(stringArg(args, "approvalToken"), ["destructive_action"], {
        payload: { action: "stop", reason: args["reason"] },
      });
      conductor.stop(textOf(args["reason"] ?? "stopped via mcp"), "mcp");
      return { stopped: true };
    default:
      throw new ConductorError("not_found", `unknown tool ${name}`);
  }
}
