import { callTool } from "#src/app/mcp/call-tool.ts";
import { type McpTool, objectSchema, str } from "#src/app/mcp/schema.ts";

export const OBSERVABILITY_TOOLS: McpTool[] = [
  {
    name: "conductor_status",
    description: "Daemon health, queue depth, blocked steps and pending approvals.",
    inputSchema: objectSchema({}),
    handler: (c) => callTool(c, "conductor_status", {}),
  },
  {
    name: "conductor_repair_legacy",
    description:
      "One-time legacy unverified repair. Dry run by default; apply archives steps without proof as legacy_unbound. It never marks an unproven step done.",
    inputSchema: objectSchema({
      apply: {
        type: "boolean",
        description: "Actually apply the repair. Omit or false for a dry run.",
      },
    }),
    handler: (c, a) => callTool(c, "conductor_repair_legacy", a),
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
    name: "conductor_budget_set",
    description: "Change a budget cap. A reason and destructive approval token are required.",
    inputSchema: objectSchema(
      {
        scope: { type: "string", enum: ["day", "workspace", "plan"] },
        scopeId: str("Scope id, defaults to the workspace"),
        period: str("Period, defaults to today"),
        attempts: { type: "number" },
        tokens: { type: "number" },
        minutes: { type: "number" },
        concurrent: { type: "number" },
        reason: str("Why the budget changes"),
        approvalToken: str("One-time destructive approval token"),
      },
      ["reason", "approvalToken"],
    ),
    handler: (c, a) => callTool(c, "conductor_budget_set", a),
  },
  {
    name: "conductor_resume",
    description: "Clear the kill switch and allow dispatch again.",
    inputSchema: objectSchema({}),
    handler: (c) => callTool(c, "conductor_resume", {}),
  },
  {
    name: "conductor_tick",
    description: "Run one Conductor tick immediately.",
    inputSchema: objectSchema({}),
    handler: (c) => callTool(c, "conductor_tick", {}),
  },
  {
    name: "conductor_selfcheck",
    description: "Run the self check and optionally repair the findings.",
    inputSchema: objectSchema({ fix: { type: "boolean", description: "Apply repairs (default true)" } }),
    handler: (c, a) => callTool(c, "conductor_selfcheck", a),
  },
  {
    name: "conductor_why",
    description: "Explain the full dispatch decision for a step, one line per gate.",
    inputSchema: objectSchema({ key: str("Step key"), planId: str("Optional plan id when the key is not unique") }, [
      "key",
    ]),
    handler: (c, a) => callTool(c, "conductor_why", a),
  },
  {
    name: "conductor_doctor",
    description: "Run the Conductor doctor checks: database integrity, migrations, expired leases and runtime.",
    inputSchema: objectSchema({}),
    handler: (c) => callTool(c, "conductor_doctor", {}),
  },
  {
    name: "conductor_compaction_stats",
    description: "Compaction outcomes and savings over the last N days.",
    inputSchema: objectSchema({ days: { type: "number", description: "Days to look back" } }),
    handler: (c, a) => callTool(c, "conductor_compaction_stats", a),
  },
  {
    name: "conductor_repair",
    description: "Run a guarded repair on a step, plan, finish or daemon.",
    inputSchema: objectSchema(
      {
        entity: { type: "string", enum: ["step", "plan", "finish", "daemon"] },
        entityId: str("Entity id"),
        action: {
          type: "string",
          enum: [
            "rebind",
            "retry-verify",
            "complete",
            "unblock",
            "retry-final",
            "reopen",
            "abandon",
            "retry",
            "adopt-merge",
            "reload",
            "drain",
          ],
        },
        reason: str("Why the repair is needed"),
      },
      ["entity", "entityId", "action", "reason"],
    ),
    handler: (c, a) => callTool(c, "conductor_repair", a),
  },
  {
    name: "conductor_session_create",
    description: "Create a Conductor session for a workspace and optionally attach it.",
    inputSchema: objectSchema(
      {
        workspaceId: str("Workspace id, defaults to the only workspace"),
        runtime: str("Runtime id, defaults to the configured runtime"),
        runtimeSessionId: str("Runtime session or thread id"),
        attach: { type: "boolean", description: "Attach the session for dispatch" },
      },
      ["runtimeSessionId"],
    ),
    handler: (c, a) => callTool(c, "conductor_session_create", a),
  },
  {
    name: "conductor_session_attach",
    description: "Attach a session so Conductor may dispatch into it.",
    inputSchema: objectSchema({ sessionId: str("Session id") }, ["sessionId"]),
    handler: (c, a) => callTool(c, "conductor_session_attach", a),
  },
  {
    name: "conductor_session_detach",
    description: "Detach a session from dispatch.",
    inputSchema: objectSchema({ sessionId: str("Session id") }, ["sessionId"]),
    handler: (c, a) => callTool(c, "conductor_session_detach", a),
  },
];
