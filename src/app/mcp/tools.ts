import { callTool } from "#src/app/mcp/call-tool.ts";
import { type McpTool, num, objectSchema, str } from "#src/app/mcp/schema.ts";

export const MCP_TOOLS: McpTool[] = [
  {
    name: "conductor_status",
    description: "Daemon health, queue depth, blocked steps and pending approvals.",
    inputSchema: objectSchema({}),
    handler: (c) => callTool(c, "conductor_status", {}),
  },
  {
    name: "conductor_memory_add",
    description: "Remember a fact, decision or outcome so later plans can recall it.",
    inputSchema: objectSchema(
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
    inputSchema: objectSchema(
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
    inputSchema: objectSchema({ limit: { type: "number", minimum: 1, maximum: 100 } }),
    handler: (c, a) => callTool(c, "conductor_runs_list", a),
  },
  {
    name: "conductor_events_recent",
    description: "Recent normalized events with type, status and timestamps. Read-only, newest first.",
    inputSchema: objectSchema({ limit: { type: "number", minimum: 1, maximum: 100 } }),
    handler: (c, a) => callTool(c, "conductor_events_recent", a),
  },
  {
    name: "conductor_metrics_get",
    description: "Current metrics counters and gauges, or a clear empty result when metrics are not configured.",
    inputSchema: objectSchema({}),
    handler: (c) => callTool(c, "conductor_metrics_get", {}),
  },
  {
    name: "conductor_t3_login",
    description:
      "Start a T3 authorization flow and return the consent URL plus a one-time sign-in code to paste there. Use when T3 calls fail with 401.",
    inputSchema: objectSchema({ mcpUrl: str("T3 MCP endpoint, defaults to the configured one") }),
    handler: (c, a) => callTool(c, "conductor_t3_login", a),
  },
  {
    name: "conductor_manifest_materialize",
    description:
      "Validate a workspace manifest against a workspace root, create its directories, and return the resolved manifest. A path that escapes the root is refused.",
    inputSchema: objectSchema(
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
    inputSchema: objectSchema(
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
    inputSchema: objectSchema({ workspaceId: str("Optional workspace id filter") }),
    handler: (c, a) => callTool(c, "conductor_sessions_list", a),
  },
  {
    name: "conductor_session_get",
    description: "Get one session with its classification reasons and plans.",
    inputSchema: objectSchema({ sessionId: str("Session id") }, ["sessionId"]),
    handler: (c, a) => callTool(c, "conductor_session_get", a),
  },
  {
    name: "conductor_classify",
    description:
      "Classify a request as ephemeral or plan-based without attaching. Returns score, reasons and proposed steps.",
    inputSchema: objectSchema(
      { request: str("The user request to classify"), mode: { type: "string", enum: ["off", "auto", "on"] } },
      ["request"],
    ),
    handler: (c, a) => callTool(c, "conductor_classify", a),
  },
  {
    name: "conductor_plan_create",
    description: "Create a draft plan (DAG of steps) for an attached session.",
    inputSchema: objectSchema(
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
    inputSchema: objectSchema({ sessionId: str("Attached session id"), goal: str("What the plan should achieve") }, [
      "sessionId",
      "goal",
    ]),
    handler: (c, a) => callTool(c, "conductor_plan_propose_turn", a),
  },
  {
    name: "conductor_model_switch",
    description:
      "Switch the model (and optional reasoning variant) of a session while it runs. The agent can call this itself to pick a better model for the work.",
    inputSchema: objectSchema(
      {
        sessionId: str("Session id"),
        model: str("Model id, for example opencode-go/deepseek-v4.1-flash#high"),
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
    inputSchema: objectSchema({}),
    handler: (c) => callTool(c, "conductor_models_get", {}),
  },
  {
    name: "conductor_models_catalog",
    description:
      "List the live T3 catalog with provider, id, label, context and reasoning variants, plus the current role assignments.",
    inputSchema: objectSchema({}),
    handler: (c) => callTool(c, "conductor_models_catalog", {}),
  },
  {
    name: "conductor_models_validate",
    description:
      "Validate a model reference and optional variant against the live T3 catalog. Returns valid, label, context, offered variants, a reason, and the closest ids when unknown.",
    inputSchema: objectSchema(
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
    inputSchema: objectSchema(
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
    inputSchema: objectSchema({}),
    handler: (c) => callTool(c, "conductor_template_list", {}),
  },
  {
    name: "conductor_plan_from_template",
    description: "Create a draft plan for a session from a built-in template.",
    inputSchema: objectSchema(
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
      "Lint step acceptance criteria before proposing a plan. Reports weak commands, empty criteria, file checks with no assertion, and (under the strong policy) a step that names an external boundary without a negative criterion.",
    inputSchema: objectSchema(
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
    inputSchema: objectSchema(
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
    inputSchema: objectSchema({ planId: str("Plan id") }, ["planId"]),
    handler: (c, a) => callTool(c, "conductor_plan_get", a),
  },
  {
    name: "conductor_plan_update",
    description: "Replace a draft plan's DAG and record a new version. Destructive: requires an approval token.",
    inputSchema: objectSchema(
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
    inputSchema: objectSchema({ planId: str("Plan id"), reason: str("Why it is being retired") }, ["planId"]),
    handler: (c, a) => callTool(c, "conductor_plan_cancel", a),
  },
  {
    name: "conductor_plan_approve",
    description: "Approve a plan that is awaiting approval and activate it.",
    inputSchema: objectSchema({ planId: str("Plan id"), decidedBy: str("Who approved"), reason: str("Reason") }, [
      "planId",
    ]),
    handler: (c, a) => callTool(c, "conductor_plan_approve", a),
  },
  {
    name: "conductor_next_step",
    description: "Return the next ready or repairing step, optionally within one plan.",
    inputSchema: objectSchema({ planId: str("Optional plan id") }),
    handler: (c, a) => callTool(c, "conductor_next_step", a),
  },
  {
    name: "conductor_step_start",
    description: "Dispatch one ready or repairing step now.",
    inputSchema: objectSchema({ stepId: str("Step id") }, ["stepId"]),
    handler: (c, a) => callTool(c, "conductor_step_start", a),
  },
  {
    name: "conductor_step_done",
    description: "Mark a step done manually. Destructive: requires an approval token.",
    inputSchema: objectSchema({ stepId: str("Step id"), approvalToken: str("One-time approval token") }, ["stepId"]),
    destructive: true,
    handler: (c, a) => callTool(c, "conductor_step_done", a),
  },
  {
    name: "conductor_step_block",
    description: "Block a step with a reason. Destructive: requires an approval token.",
    inputSchema: objectSchema(
      { stepId: str("Step id"), reason: str("Reason"), approvalToken: str("One-time approval token") },
      ["stepId"],
    ),
    destructive: true,
    handler: (c, a) => callTool(c, "conductor_step_block", a),
  },
  {
    name: "conductor_task_create",
    description: "Create a manual task.",
    inputSchema: objectSchema(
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
    inputSchema: objectSchema({
      status: { type: "string", enum: ["new", "planned", "in_progress", "done", "dropped"] },
    }),
    handler: (c, a) => callTool(c, "conductor_task_list", a),
  },
  {
    name: "conductor_approval_list",
    description: "List approvals, optionally by status.",
    inputSchema: objectSchema({
      status: { type: "string", enum: ["pending", "approved", "denied", "expired", "cancelled"] },
    }),
    handler: (c, a) => callTool(c, "conductor_approval_list", a),
  },
  {
    name: "conductor_approve",
    description: "Approve a pending approval. Merge and destructive approvals require an approval token.",
    inputSchema: objectSchema(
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
    inputSchema: objectSchema({ approvalId: str("Approval id"), decidedBy: str("Who denied"), reason: str("Reason") }, [
      "approvalId",
    ]),
    handler: (c, a) => callTool(c, "conductor_deny", a),
  },
  {
    name: "conductor_budget_get",
    description: "Read budget limits and usage.",
    inputSchema: objectSchema({}),
    handler: (c) => callTool(c, "conductor_budget_get", {}),
  },
  {
    name: "conductor_stop",
    description: "Stop dispatch with the kill switch. Destructive: requires an approval token.",
    inputSchema: objectSchema({ reason: str("Reason"), approvalToken: str("One-time approval token") }),
    destructive: true,
    handler: (c, a) => callTool(c, "conductor_stop", a),
  },
];

export function toolByName(name: string): McpTool | undefined {
  return MCP_TOOLS.find((tool) => tool.name === name);
}
