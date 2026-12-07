import { resolve } from "node:path";
import { lintAcceptance } from "../acceptance";
import { listApprovals } from "../capabilities/approvals";
import { getPlan, getPlanSteps, getStep, listPlans } from "../capabilities/plans";
import { getSession, listSessions } from "../capabilities/sessions";
import {
  type ApprovalStatus,
  blockStep,
  completeStepManually,
  getWorkspace,
  listBudgets,
  listTasks,
  type TaskStatus,
  upsertTask,
} from "../domain";
import { createDraftPlan, type PlanProposal, parsePlanProposal } from "../planner";
import { materializeManifest } from "../runtime";
import type { Conductor } from "../service";
import { ConductorError, parseJson } from "../shared/core";
import { instantiateTemplate, listTemplates } from "../templates";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  destructive?: boolean;
  handler: (conductor: Conductor, args: Record<string, unknown>) => Promise<unknown> | unknown;
}

const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const str = (description: string): Record<string, unknown> => ({ type: "string", description });
const num = (description: string): Record<string, unknown> => ({ type: "number", description });

export interface ValidationIssue {
  path: string;
  message: string;
}

/**
 * A JSON-Schema subset: object with required and properties, array with items,
 * string/number/boolean, and enum. Unknown keys are allowed on purpose.
 */
export function validateAgainstSchema(
  schema: Record<string, unknown>,
  value: unknown,
  path = "$",
): ValidationIssue | null {
  const type = schema.type as string | undefined;
  if (type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { path, message: "expected object" };
    }
    const object = value as Record<string, unknown>;
    for (const key of (schema.required as string[] | undefined) ?? []) {
      if (object[key] === undefined) return { path: `${path}.${key}`, message: "is required" };
    }
    const properties = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const [key, child] of Object.entries(properties)) {
      if (object[key] === undefined) continue;
      const issue = validateAgainstSchema(child, object[key], `${path}.${key}`);
      if (issue) return issue;
    }
    return null;
  }
  if (type === "array") {
    if (!Array.isArray(value)) return { path, message: "expected array" };
    const items = schema.items as Record<string, unknown> | undefined;
    if (items) {
      for (let i = 0; i < value.length; i++) {
        const issue = validateAgainstSchema(items, value[i], `${path}[${i}]`);
        if (issue) return issue;
      }
    }
    return null;
  }
  if (type === "string" && typeof value !== "string") return { path, message: "expected string" };
  if (type === "number" && (typeof value !== "number" || Number.isNaN(value)))
    return { path, message: "expected number" };
  if (type === "boolean" && typeof value !== "boolean") return { path, message: "expected boolean" };
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return { path, message: `must be one of ${schema.enum.join(", ")}` };
  }
  return null;
}

function resolveWorkspaceId(conductor: Conductor, args: Record<string, unknown>): string {
  if (args.workspaceId) return String(args.workspaceId);
  if (args.sessionId) {
    const session = getSession(conductor.db, String(args.sessionId));
    if (session) return session.workspace_id;
  }
  const first = conductor.db.query("SELECT id FROM workspaces ORDER BY created_at LIMIT 1").get() as {
    id: string;
  } | null;
  if (!first) throw new ConductorError("invalid_input", "no workspace exists");
  return first.id;
}

async function callTool(conductor: Conductor, name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "conductor_status":
      return conductor.status();
    case "conductor_memory_add": {
      const workspaceId = resolveWorkspaceId(conductor, args);
      return conductor.remember({
        workspaceId,
        planId: args.planId ? String(args.planId) : undefined,
        kind: String(args.kind ?? "note"),
        text: String(args.text),
        tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
      });
    }
    case "conductor_memory_search": {
      const workspaceId = resolveWorkspaceId(conductor, args);
      return conductor.recall(String(args.query), {
        workspaceId,
        limit: args.limit ? Number(args.limit) : undefined,
      });
    }
    case "conductor_runs_list":
      return conductor.recentRuns(args.limit ? Number(args.limit) : undefined);
    case "conductor_events_recent":
      return conductor.recentEvents(args.limit ? Number(args.limit) : undefined);
    case "conductor_metrics_get":
      return conductor.metricsSnapshot();
    case "conductor_t3_login": {
      const mcpUrl = String(args.mcpUrl ?? conductor.config.runtime.t3code?.mcpUrl ?? "");
      if (!mcpUrl) throw new ConductorError("invalid_input", "no T3 MCP URL is configured");
      return conductor.startT3Login({ mcpUrl, timeoutMs: 15_000 });
    }
    case "conductor_manifest_materialize": {
      const workspaceId = resolveWorkspaceId(conductor, args);
      const workspace = getWorkspace(conductor.db, workspaceId);
      if (!workspace) throw new ConductorError("not_found", `workspace ${workspaceId}`);
      const baseDir = args.baseDir ? resolve(workspace.root_path, String(args.baseDir)) : workspace.root_path;
      return materializeManifest(
        {
          rootPath: String(args.rootPath),
          files: Array.isArray(args.files) ? args.files.map(String) : undefined,
          env: (args.env as Record<string, string> | undefined) ?? undefined,
          mounts: Array.isArray(args.mounts) ? (args.mounts as { source: string; target: string }[]) : undefined,
        },
        baseDir,
      );
    }
    case "conductor_search":
      return conductor.search(String(args.query), {
        kind: args.kind ? String(args.kind) : undefined,
        limit: args.limit ? Number(args.limit) : undefined,
      });
    case "conductor_sessions_list":
      return listSessions(conductor.db, args.workspaceId as string | undefined).map((s) => ({
        ...s,
        classification_reasons: parseJson(s.classification_reasons_json, []),
      }));
    case "conductor_session_get": {
      const session = getSession(conductor.db, String(args.sessionId));
      if (!session) throw new ConductorError("not_found", `session ${args.sessionId}`);
      const plans = conductor.listPlans().filter((p) => p.session_id === session.id);
      return { session, reasons: parseJson(session.classification_reasons_json, []), plans };
    }
    case "conductor_classify":
      return conductor.classifyRequest(String(args.request), { mode: args.mode as "off" | "auto" | "on" | undefined });
    case "conductor_plan_create":
      return conductor.createPlan({
        sessionId: String(args.sessionId),
        title: String(args.title),
        goal: String(args.goal),
        steps: args.steps as never,
        finalCheck: args.finalCheck as never,
        requireApproach: args.requireApproach === true,
        author: args.author ? String(args.author) : "mcp",
      });
    case "conductor_plan_propose_turn":
      return conductor.proposePlan({ sessionId: String(args.sessionId), goal: String(args.goal) });
    case "conductor_model_switch": {
      await conductor.switchSessionModel(String(args.sessionId), {
        model: String(args.model),
        provider: args.provider ? String(args.provider) : undefined,
        instanceId: args.instanceId ? String(args.instanceId) : undefined,
        variant: args.variant ? String(args.variant) : undefined,
      });
      return { switched: true, sessionId: args.sessionId, model: args.model, variant: args.variant ?? null };
    }
    case "conductor_models_get":
      return conductor.modelCatalogWithLive();
    case "conductor_models_catalog":
      return conductor.modelCatalogWithLive();
    case "conductor_models_validate":
      return conductor.validateModel(String(args.model), args.variant === undefined ? undefined : String(args.variant));
    case "conductor_models_set": {
      const role = args.role === undefined ? undefined : String(args.role);
      if (role && !["plan", "execute", "review"].includes(role)) {
        throw new ConductorError("invalid_input", `unknown role: ${role}`);
      }
      if (args.models !== undefined && !Array.isArray(args.models)) {
        throw new ConductorError("invalid_input", "models must be an array");
      }
      const models = Array.isArray(args.models) ? args.models.map(String) : undefined;
      if (role && (!models || models.length === 0)) {
        throw new ConductorError("invalid_input", "models must be a non-empty array");
      }
      return conductor.setModels({
        role: role as "plan" | "execute" | "review" | undefined,
        models,
        runtimeModel: args.runtimeModel === undefined ? undefined : String(args.runtimeModel),
        allowSubq: args.allowSubq === true,
        actor: args.actor === undefined ? undefined : String(args.actor),
        approvalToken: args.approvalToken === undefined ? undefined : String(args.approvalToken),
      });
    }
    case "conductor_template_list":
      return listTemplates();
    case "conductor_plan_from_template": {
      const vars = (args.vars ?? {}) as Record<string, string>;
      const template = instantiateTemplate(String(args.template), vars);
      return conductor.createPlan({
        sessionId: String(args.sessionId),
        title: template.title,
        goal: template.goal,
        steps: template.steps,
        author: "template",
      });
    }
    case "conductor_plan_lint": {
      const steps = (args.steps ?? []) as { key?: string; acceptance?: unknown[] }[];
      return steps.map((step) => ({
        key: step.key ?? null,
        ...lintAcceptance(step.acceptance as never),
      }));
    }
    case "conductor_plan_propose": {
      const sessionId = String(args.sessionId ?? "");
      const proposal =
        args.proposal && typeof args.proposal === "object"
          ? (args.proposal as PlanProposal)
          : parsePlanProposal(String(args.text ?? ""));
      return createDraftPlan(conductor.db, (input) => conductor.createPlan(input), sessionId, proposal);
    }
    case "conductor_plan_get": {
      const plan = getPlan(conductor.db, String(args.planId));
      if (!plan) throw new ConductorError("not_found", `plan ${args.planId}`);
      const children = listPlans(conductor.db).filter((candidate) => candidate.parent_plan_id === plan.id);
      return { plan, steps: getPlanSteps(conductor.db, plan.id), children };
    }
    case "conductor_plan_update": {
      conductor.requireDestructiveToken(args.approvalToken as string | undefined, ["destructive_action"], {
        planId: String(args.planId),
        payload: { action: "plan_update", planId: args.planId },
      });
      return conductor.updatePlan(
        String(args.planId),
        {
          title: args.title as string | undefined,
          goal: args.goal as string | undefined,
          steps: args.steps as never,
        },
        args.actor ? String(args.actor) : "mcp",
      );
    }
    case "conductor_plan_cancel":
      return conductor.cancelPlan(String(args.planId), args.reason ? String(args.reason) : "cancelled via mcp");
    case "conductor_plan_approve":
      return conductor.approvePlan(
        String(args.planId),
        String(args.decidedBy ?? "mcp"),
        args.reason as string | undefined,
      );
    case "conductor_next_step": {
      const plans = args.planId ? [getPlan(conductor.db, String(args.planId))] : conductor.listPlans();
      for (const plan of plans) {
        if (!plan) continue;
        const step = getPlanSteps(conductor.db, plan.id).find((s) => s.status === "ready" || s.status === "repairing");
        if (step) return step;
      }
      return null;
    }
    case "conductor_step_start":
      return { started: await conductor.startStep(String(args.stepId)) };
    case "conductor_step_done": {
      const step = getStep(conductor.db, String(args.stepId));
      if (!step) throw new ConductorError("not_found", `step ${args.stepId}`);
      conductor.requireDestructiveToken(args.approvalToken as string | undefined, ["destructive_action"], {
        planId: step.plan_id,
        stepId: step.id,
        payload: { action: "step_done", stepId: step.id },
      });
      return completeStepManually(conductor.db, step.id, conductor.clock.now());
    }
    case "conductor_step_block": {
      const step = getStep(conductor.db, String(args.stepId));
      if (!step) throw new ConductorError("not_found", `step ${args.stepId}`);
      conductor.requireDestructiveToken(args.approvalToken as string | undefined, ["destructive_action"], {
        planId: step.plan_id,
        stepId: step.id,
        payload: { action: "step_block", stepId: step.id, reason: args.reason },
      });
      return blockStep(conductor.db, step.id, conductor.clock.now(), args.reason as string | undefined);
    }
    case "conductor_task_create":
      return upsertTask(conductor.db, {
        source: "manual",
        sourceId: String(args.sourceId ?? crypto.randomUUID()),
        title: String(args.title),
        body: args.body as string | undefined,
        url: args.url as string | undefined,
        priority: Number(args.priority ?? 0),
        dedupeKey: String(args.dedupeKey ?? `manual:${crypto.randomUUID()}`),
        now: conductor.clock.now(),
      }).task;
    case "conductor_task_list":
      return listTasks(conductor.db, args.status as TaskStatus | undefined);
    case "conductor_approval_list":
      return listApprovals(conductor.db, args.status as ApprovalStatus | undefined);
    case "conductor_approve": {
      const approvalId = String(args.approvalId);
      const approval = listApprovals(conductor.db).find((a) => a.id === approvalId);
      if (!approval) throw new ConductorError("not_found", `approval ${approvalId}`);
      if ((approval.kind === "merge_approval" || approval.kind === "destructive_action") && !args.approvalToken) {
        throw new ConductorError("approval_required", "this approval requires an approval token");
      }
      return conductor.decide(
        approvalId,
        "approved",
        String(args.decidedBy ?? "mcp"),
        args.reason as string | undefined,
      );
    }
    case "conductor_deny":
      return conductor.decide(
        String(args.approvalId),
        "denied",
        String(args.decidedBy ?? "mcp"),
        args.reason as string | undefined,
      );
    case "conductor_budget_get":
      return listBudgets(conductor.db);
    case "conductor_stop":
      conductor.requireDestructiveToken(args.approvalToken as string | undefined, ["destructive_action"], {
        payload: { action: "stop", reason: args.reason },
      });
      conductor.stop(String(args.reason ?? "stopped via mcp"), "mcp");
      return { stopped: true };
    default:
      throw new ConductorError("not_found", `unknown tool ${name}`);
  }
}

export const MCP_TOOLS: McpTool[] = [
  {
    name: "conductor_status",
    description: "Daemon health, queue depth, blocked steps and pending approvals.",
    inputSchema: obj({}),
    handler: (c) => callTool(c, "conductor_status", {}),
  },
  {
    name: "conductor_memory_add",
    description: "Remember a fact, decision or outcome so later plans can recall it.",
    inputSchema: obj(
      {
        text: str("What to remember"),
        kind: str("Category, for example decision, note or plan_outcome"),
        workspaceId: str("Workspace id (or pass sessionId)"),
        sessionId: str("Session id, used to resolve the workspace"),
        planId: str("Optional related plan"),
        tags: { type: "array", items: { type: "string" } },
      },
      ["text"],
    ),
    handler: (c, a) => callTool(c, "conductor_memory_add", a),
  },
  {
    name: "conductor_memory_search",
    description: "Recall memories in a workspace by full text, best match first.",
    inputSchema: obj(
      {
        query: str("Words to search for"),
        workspaceId: str("Workspace id (or pass sessionId)"),
        sessionId: str("Session id, used to resolve the workspace"),
        limit: { type: "number" },
      },
      ["query"],
    ),
    handler: (c, a) => callTool(c, "conductor_memory_search", a),
  },
  {
    name: "conductor_runs_list",
    description: "Recent runs with step key, status and start/end times. Read-only, newest first.",
    inputSchema: obj({ limit: { type: "number", minimum: 1, maximum: 100 } }),
    handler: (c, a) => callTool(c, "conductor_runs_list", a),
  },
  {
    name: "conductor_events_recent",
    description: "Recent normalized events with type, status and timestamps. Read-only, newest first.",
    inputSchema: obj({ limit: { type: "number", minimum: 1, maximum: 100 } }),
    handler: (c, a) => callTool(c, "conductor_events_recent", a),
  },
  {
    name: "conductor_metrics_get",
    description: "Current metrics counters and gauges, or a clear empty result when metrics are not configured.",
    inputSchema: obj({}),
    handler: (c) => callTool(c, "conductor_metrics_get", {}),
  },
  {
    name: "conductor_t3_login",
    description:
      "Start a T3 authorization flow and return the consent URL plus a one-time sign-in code to paste there. Use when T3 calls fail with 401.",
    inputSchema: obj({ mcpUrl: str("T3 MCP endpoint, defaults to the configured one") }),
    handler: (c, a) => callTool(c, "conductor_t3_login", a),
  },
  {
    name: "conductor_manifest_materialize",
    description:
      "Validate a workspace manifest against a workspace root, create its directories, and return the resolved manifest. A path that escapes the root is refused.",
    inputSchema: obj(
      {
        rootPath: str("Root of the run, relative or absolute inside the workspace"),
        sessionId: str("Session id, to resolve the workspace"),
        workspaceId: str("Workspace id (alternative to sessionId)"),
        baseDir: str("Optional subdirectory of the workspace root"),
        files: { type: "array", items: { type: "string" }, description: "Files to reserve directories for" },
        env: { type: "object", description: "Environment for the run" },
        mounts: { type: "array", items: { type: "object" }, description: "{source, target} pairs" },
      },
      ["rootPath"],
    ),
    handler: (c, a) => callTool(c, "conductor_manifest_materialize", a),
  },
  {
    name: "conductor_search",
    description: "Full-text search over recorded events, plans and steps. Returns kind, entity id and a snippet.",
    inputSchema: obj(
      {
        query: str("Words to search for"),
        kind: { type: "string", enum: ["event", "plan", "step", "memory"] },
        limit: { type: "number", description: "Max hits (default 20)" },
      },
      ["query"],
    ),
    handler: (c, a) => callTool(c, "conductor_search", a),
  },
  {
    name: "conductor_sessions_list",
    description: "List sessions with their mode, classification score and decision.",
    inputSchema: obj({ workspaceId: str("Optional workspace id filter") }),
    handler: (c, a) => callTool(c, "conductor_sessions_list", a),
  },
  {
    name: "conductor_session_get",
    description: "Get one session with its classification reasons and plans.",
    inputSchema: obj({ sessionId: str("Session id") }, ["sessionId"]),
    handler: (c, a) => callTool(c, "conductor_session_get", a),
  },
  {
    name: "conductor_classify",
    description:
      "Classify a request as ephemeral or plan-based without attaching. Returns score, reasons and proposed steps.",
    inputSchema: obj(
      { request: str("The user request to classify"), mode: { type: "string", enum: ["off", "auto", "on"] } },
      ["request"],
    ),
    handler: (c, a) => callTool(c, "conductor_classify", a),
  },
  {
    name: "conductor_plan_create",
    description: "Create a draft plan (DAG of steps) for an attached session.",
    inputSchema: obj(
      {
        sessionId: str("Session id"),
        title: str("Plan title"),
        goal: str("Plan goal"),
        author: str("Author"),
        steps: {
          type: "array",
          description: "Steps: {key,title,description,acceptance?,dependsOn?,priority?,maxAttempts?}",
          items: { type: "object" },
        },
        finalCheck: {
          type: "array",
          description: "Plan-level acceptance criteria run before the plan may be marked done",
          items: { type: "object" },
        },
        requireApproach: {
          type: "boolean",
          description: "Prepend a written-approach step that every other step depends on",
        },
      },
      ["sessionId", "title", "goal", "steps"],
    ),
    handler: (c, a) => callTool(c, "conductor_plan_create", a),
  },
  {
    name: "conductor_plan_propose_turn",
    description:
      "Ask the agent in a session to draft a plan from a goal. The reply is parsed and validated into a draft plan asynchronously.",
    inputSchema: obj({ sessionId: str("Attached session id"), goal: str("What the plan should achieve") }, [
      "sessionId",
      "goal",
    ]),
    handler: (c, a) => callTool(c, "conductor_plan_propose_turn", a),
  },
  {
    name: "conductor_model_switch",
    description:
      "Switch the model (and optional reasoning variant) of a session while it runs. The agent can call this itself to pick a better model for the work.",
    inputSchema: obj(
      {
        sessionId: str("Session id"),
        model: str("Model id, for example subq/subq-savant-1.4"),
        variant: str("Optional variant or effort, for example high, max, low"),
        provider: str("Optional provider instance (T3)"),
        instanceId: str("Optional provider instance id (T3)"),
      },
      ["sessionId", "model"],
    ),
    handler: (c, a) => callTool(c, "conductor_model_switch", a),
  },
  {
    name: "conductor_models_get",
    description:
      "Read the configured role catalog, model health, the resolved runtime model, and the live T3 catalog when a source is available.",
    inputSchema: obj({}),
    handler: (c) => callTool(c, "conductor_models_get", {}),
  },
  {
    name: "conductor_models_catalog",
    description:
      "List the live T3 catalog with provider, id, label, context and reasoning variants, plus the current role assignments.",
    inputSchema: obj({}),
    handler: (c) => callTool(c, "conductor_models_catalog", {}),
  },
  {
    name: "conductor_models_validate",
    description:
      "Validate a model reference and optional variant against the live T3 catalog. Returns valid, label, context, offered variants, a reason, and the closest ids when unknown.",
    inputSchema: obj(
      {
        model: str("Model reference, for example opencode-go/deepseek-v4.1-flash"),
        variant: str("Optional reasoning variant, for example high"),
      },
      ["model"],
    ),
    handler: (c, a) => callTool(c, "conductor_models_validate", a),
  },
  {
    name: "conductor_models_set",
    description:
      "Validate and persist a model change. Set role+models, runtimeModel, or both. Writes conductor.json atomically and audits models.changed. A destructive approval token is required when the process owns a config file. SubQ is refused unless allowSubq is true.",
    inputSchema: obj(
      {
        role: { type: "string", enum: ["plan", "execute", "review"] },
        models: { type: "array", items: { type: "string" }, description: "Ordered model ids, first is preferred" },
        runtimeModel: str("Set runtime.t3code.model, for example opencode-go/deepseek-v4.1-flash#high"),
        allowSubq: { type: "boolean", description: "Allow a SubQ model (default false)" },
        actor: str("Who made the change, recorded in the audit row"),
        approvalToken: str("One-time destructive approval token"),
      },
      [],
    ),
    handler: (c, a) => callTool(c, "conductor_models_set", a),
  },
  {
    name: "conductor_template_list",
    description: "List the built-in plan templates and the variables each one needs.",
    inputSchema: obj({}),
    handler: (c) => callTool(c, "conductor_template_list", {}),
  },
  {
    name: "conductor_plan_from_template",
    description: "Create a draft plan for a session from a built-in template.",
    inputSchema: obj(
      {
        sessionId: str("Attached session id"),
        template: { type: "string", enum: ["web-app", "cli", "data-migration", "bugfix"] },
        vars: { type: "object", description: "Template variables, for example {appName: 'acme'}" },
      },
      ["sessionId", "template"],
    ),
    handler: (c, a) => callTool(c, "conductor_plan_from_template", a),
  },
  {
    name: "conductor_plan_lint",
    description:
      "Lint step acceptance criteria before proposing a plan. Warns on grep-only commands, empty criteria and file checks with no assertion.",
    inputSchema: obj(
      {
        steps: {
          type: "array",
          description: "Steps: {key, acceptance}",
          items: { type: "object" },
        },
      },
      ["steps"],
    ),
    handler: (c, a) => callTool(c, "conductor_plan_lint", a),
  },
  {
    name: "conductor_plan_propose",
    description:
      "Create a draft plan from a proposal. Pass either a proposal object or agent text containing a fenced json block {title, goal, steps}. Steps need acceptance criteria and form a DAG.",
    inputSchema: obj(
      {
        sessionId: str("Attached session id"),
        proposal: { type: "object", description: "Structured proposal (alternative to text)" },
        text: str("Agent text containing a fenced json proposal"),
      },
      ["sessionId"],
    ),
    handler: (c, a) => callTool(c, "conductor_plan_propose", a),
  },
  {
    name: "conductor_plan_get",
    description: "Get a plan with its current steps and status.",
    inputSchema: obj({ planId: str("Plan id") }, ["planId"]),
    handler: (c, a) => callTool(c, "conductor_plan_get", a),
  },
  {
    name: "conductor_plan_update",
    description: "Replace a draft plan's DAG and record a new version. Destructive: requires an approval token.",
    inputSchema: obj(
      {
        planId: str("Plan id"),
        title: str("New title"),
        goal: str("New goal"),
        steps: { type: "array", items: { type: "object" } },
        approvalToken: str("One-time approval token"),
        actor: str("Actor"),
      },
      ["planId", "steps"],
    ),
    destructive: true,
    handler: (c, a) => callTool(c, "conductor_plan_update", a),
  },
  {
    name: "conductor_plan_cancel",
    description: "Cancel an active, blocked or draft plan with a recorded reason. Steps in flight are cancelled.",
    inputSchema: obj({ planId: str("Plan id"), reason: str("Why it is being retired") }, ["planId"]),
    handler: (c, a) => callTool(c, "conductor_plan_cancel", a),
  },
  {
    name: "conductor_plan_approve",
    description: "Approve a plan that is awaiting approval and activate it.",
    inputSchema: obj({ planId: str("Plan id"), decidedBy: str("Who approved"), reason: str("Reason") }, ["planId"]),
    handler: (c, a) => callTool(c, "conductor_plan_approve", a),
  },
  {
    name: "conductor_next_step",
    description: "Return the next ready or repairing step, optionally within one plan.",
    inputSchema: obj({ planId: str("Optional plan id") }),
    handler: (c, a) => callTool(c, "conductor_next_step", a),
  },
  {
    name: "conductor_step_start",
    description: "Dispatch one ready or repairing step now.",
    inputSchema: obj({ stepId: str("Step id") }, ["stepId"]),
    handler: (c, a) => callTool(c, "conductor_step_start", a),
  },
  {
    name: "conductor_step_done",
    description: "Mark a step done manually. Destructive: requires an approval token.",
    inputSchema: obj({ stepId: str("Step id"), approvalToken: str("One-time approval token") }, ["stepId"]),
    destructive: true,
    handler: (c, a) => callTool(c, "conductor_step_done", a),
  },
  {
    name: "conductor_step_block",
    description: "Block a step with a reason. Destructive: requires an approval token.",
    inputSchema: obj({ stepId: str("Step id"), reason: str("Reason"), approvalToken: str("One-time approval token") }, [
      "stepId",
    ]),
    destructive: true,
    handler: (c, a) => callTool(c, "conductor_step_block", a),
  },
  {
    name: "conductor_task_create",
    description: "Create a manual task.",
    inputSchema: obj(
      {
        title: str("Task title"),
        body: str("Task body"),
        url: str("Task url"),
        priority: num("Priority"),
        dedupeKey: str("Dedupe key"),
      },
      ["title"],
    ),
    handler: (c, a) => callTool(c, "conductor_task_create", a),
  },
  {
    name: "conductor_task_list",
    description: "List tasks, optionally by status.",
    inputSchema: obj({ status: { type: "string", enum: ["new", "planned", "in_progress", "done", "dropped"] } }),
    handler: (c, a) => callTool(c, "conductor_task_list", a),
  },
  {
    name: "conductor_approval_list",
    description: "List approvals, optionally by status.",
    inputSchema: obj({ status: { type: "string", enum: ["pending", "approved", "denied", "expired", "cancelled"] } }),
    handler: (c, a) => callTool(c, "conductor_approval_list", a),
  },
  {
    name: "conductor_approve",
    description: "Approve a pending approval. Merge and destructive approvals require an approval token.",
    inputSchema: obj(
      {
        approvalId: str("Approval id"),
        decidedBy: str("Who approved"),
        reason: str("Reason"),
        approvalToken: str("Token for merge or destructive approvals"),
      },
      ["approvalId"],
    ),
    handler: (c, a) => callTool(c, "conductor_approve", a),
  },
  {
    name: "conductor_deny",
    description: "Deny a pending approval.",
    inputSchema: obj({ approvalId: str("Approval id"), decidedBy: str("Who denied"), reason: str("Reason") }, [
      "approvalId",
    ]),
    handler: (c, a) => callTool(c, "conductor_deny", a),
  },
  {
    name: "conductor_budget_get",
    description: "Read budget limits and usage.",
    inputSchema: obj({}),
    handler: (c) => callTool(c, "conductor_budget_get", {}),
  },
  {
    name: "conductor_stop",
    description: "Stop dispatch with the kill switch. Destructive: requires an approval token.",
    inputSchema: obj({ reason: str("Reason"), approvalToken: str("One-time approval token") }),
    destructive: true,
    handler: (c, a) => callTool(c, "conductor_stop", a),
  },
];

export function toolByName(name: string): McpTool | undefined {
  return MCP_TOOLS.find((tool) => tool.name === name);
}

export async function handleMcpMessage(conductor: Conductor, message: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  const id = message.id ?? null;
  if (message.method.startsWith("notifications/")) return null;
  if (message.method === "initialize") {
    const requested = message.params?.protocolVersion;
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: typeof requested === "string" ? requested : "2025-11-25",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "conductor", version: "0.1.0" },
      },
    };
  }
  if (message.method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (message.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOLS.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      },
    };
  }
  if (message.method === "tools/call") {
    const name = message.params?.name;
    const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
    const tool = typeof name === "string" ? toolByName(name) : undefined;
    if (!tool) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool: ${String(name)}` } };
    }
    // Validate before the handler: invalid arguments never reach the engine.
    const issue = validateAgainstSchema(tool.inputSchema, args);
    if (issue) {
      const structured = {
        code: "invalid_input",
        message: `invalid argument at ${issue.path}: ${issue.message}`,
        details: issue,
        retryable: false,
      };
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify({ error: structured }) }], isError: true },
      };
    }
    try {
      const value = await tool.handler(conductor, args);
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(value ?? null) }], isError: false },
      };
    } catch (error) {
      const structured =
        error instanceof ConductorError
          ? { code: error.code, message: error.message, details: error.details, retryable: error.retryable }
          : { code: "internal", message: error instanceof Error ? error.message : String(error) };
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify({ error: structured }) }], isError: true },
      };
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${message.method}` } };
}

export async function serveMcpStdio(conductor: Conductor): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        try {
          const message = JSON.parse(line) as JsonRpcRequest;
          const response = await handleMcpMessage(conductor, message);
          if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
        } catch (error) {
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `parse error: ${String(error)}` } })}\n`,
          );
        }
      }
      index = buffer.indexOf("\n");
    }
  }
}
