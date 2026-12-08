import { OBSERVABILITY_TOOLS } from "#src/app/mcp/tools-observability.ts";
import { PLAN_TOOLS } from "#src/app/mcp/tools-plans.ts";
import type { McpTool } from "#src/app/mcp/schema.ts";

export const MCP_TOOLS: McpTool[] = [...OBSERVABILITY_TOOLS, ...PLAN_TOOLS];

export function toolByName(name: string): McpTool | undefined {
  return MCP_TOOLS.find((tool) => tool.name === name);
}
