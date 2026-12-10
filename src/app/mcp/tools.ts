import type { McpTool } from "#src/app/mcp/schema.ts";
import { FACT_TOOLS } from "#src/app/mcp/tools-facts.ts";
import { OBSERVABILITY_TOOLS } from "#src/app/mcp/tools-observability.ts";
import { PLAN_TOOLS } from "#src/app/mcp/tools-plans.ts";
import { STATUS_TOOLS } from "#src/app/mcp/tools-status.ts";
import { STEWARD_TOOLS } from "#src/app/mcp/tools-steward.ts";

export const MCP_TOOLS: McpTool[] = [
  ...OBSERVABILITY_TOOLS,
  ...PLAN_TOOLS,
  ...STATUS_TOOLS,
  ...STEWARD_TOOLS,
  ...FACT_TOOLS,
];

export function toolByName(name: string): McpTool | undefined {
  return MCP_TOOLS.find((tool) => tool.name === name);
}
