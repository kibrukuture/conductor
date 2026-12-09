import { callTool } from "#src/app/mcp/call-tool.ts";
import { type McpTool, num, objectSchema, str } from "#src/app/mcp/schema.ts";

export const STEWARD_TOOLS: McpTool[] = [
  {
    name: "conductor_steward_status",
    description:
      "The Steward row for the workspace: state, active and next plan, draft count, last handoff, failures and last missing fact.",
    inputSchema: objectSchema({ workspaceId: str("Optional workspace id; defaults to the host workspace") }),
    handler: (c, a) => callTool(c, "conductor_steward_status", a),
  },
  {
    name: "conductor_steward_run",
    description: "Run one Steward phase now and return whether it advanced and the latest decision.",
    inputSchema: objectSchema({ workspaceId: str("Optional workspace id; defaults to the host workspace") }),
    handler: (c, a) => callTool(c, "conductor_steward_run", a),
  },
  {
    name: "conductor_steward_pause",
    description: "Pause the Steward for the workspace and return the updated row.",
    inputSchema: objectSchema({ workspaceId: str("Optional workspace id; defaults to the host workspace") }),
    handler: (c, a) => callTool(c, "conductor_steward_pause", a),
  },
  {
    name: "conductor_steward_resume",
    description: "Resume the Steward for the workspace and return the updated row.",
    inputSchema: objectSchema({ workspaceId: str("Optional workspace id; defaults to the host workspace") }),
    handler: (c, a) => callTool(c, "conductor_steward_resume", a),
  },
  {
    name: "conductor_steward_history",
    description: "The Steward decision ledger, newest first. Limit is 1 to 50.",
    inputSchema: objectSchema({
      workspaceId: str("Optional workspace id; defaults to the host workspace"),
      limit: num("Maximum decisions to return, 1 to 50"),
    }),
    handler: (c, a) => callTool(c, "conductor_steward_history", a),
  },
];
