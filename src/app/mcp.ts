// MCP schema, dispatch and server, split by role.

export { type JsonRpcRequest, type JsonRpcResponse, validateAgainstSchema } from "#src/app/mcp/schema.ts";
export { handleMcpMessage, serveMcpStdio } from "#src/app/mcp/server.ts";
export { MCP_TOOLS } from "#src/app/mcp/tools.ts";
