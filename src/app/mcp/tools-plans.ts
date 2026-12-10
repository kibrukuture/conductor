import { callTool } from "#src/app/mcp/call-tool.ts";
import { type McpTool, num, objectSchema, str } from "#src/app/mcp/schema.ts";

export const PLAN_TOOLS: McpTool[] = [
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
    name: "conductor_plan_delete",
    description: "Hard delete a plan after confirming its exact title. Refused while a run is live.",
    inputSchema: objectSchema({ planId: str("Plan id"), confirmTitle: str("The exact plan title") }, [
      "planId",
      "confirmTitle",
    ]),
    handler: (c, a) => callTool(c, "conductor_plan_delete", a),
  },
  {
    name: "conductor_plan_priority",
    description: "Set a draft plan's queue priority. Lower numbers run first. Only a draft has a queue position.",
    inputSchema: objectSchema(
      {
        planId: str("Plan id"),
        priority: num("Priority number, lower runs first"),
        reason: str("Why this position"),
      },
      ["planId", "priority"],
    ),
    handler: (c, a) => callTool(c, "conductor_plan_priority", a),
  },
  {
    name: "conductor_plan_abandon",
    description: "Abandon a plan and record the reason.",
    inputSchema: objectSchema({ planId: str("Plan id"), reason: str("Why the plan is abandoned") }, ["planId"]),
    handler: (c, a) => callTool(c, "conductor_plan_abandon", a),
  },
  {
    name: "conductor_plan_pause",
    description: "Pause an active plan. No new step dispatches until it is resumed.",
    inputSchema: objectSchema({ planId: str("Plan id") }, ["planId"]),
    handler: (c, a) => callTool(c, "conductor_plan_pause", a),
  },
  {
    name: "conductor_plan_resume",
    description: "Resume a paused plan when no other plan is active.",
    inputSchema: objectSchema({ planId: str("Plan id") }, ["planId"]),
    handler: (c, a) => callTool(c, "conductor_plan_resume", a),
  },
  {
    name: "conductor_plan_list",
    description: "List plans, optionally filtered by status.",
    inputSchema: objectSchema({
      status: {
        type: "string",
        enum: ["draft", "awaiting_approval", "active", "paused", "blocked", "done", "cancelled"],
      },
    }),
    handler: (c, a) => callTool(c, "conductor_plan_list", a),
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
    description: "Mark a step done manually with a reason. Destructive: requires an approval token.",
    inputSchema: objectSchema(
      {
        stepId: str("Step id"),
        reason: str("Why the step is done"),
        commit: str("Commit that proves the work"),
        noCommit: { type: "boolean", description: "Explicitly record that no commit exists" },
        approvalToken: str("One-time approval token"),
      },
      ["stepId", "reason"],
    ),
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
