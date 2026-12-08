import {
  type JsonRpcRequest,
  type JsonRpcResponse,
  parseJsonRpcRequest,
  validateAgainstSchema,
} from "#src/app/mcp/schema.ts";
import { MCP_TOOLS, toolByName } from "#src/app/mcp/tools.ts";
import type { Conductor } from "#src/engine/service.ts";
import { recordOf } from "#src/runtime/payloads.ts";
import { ConductorError } from "#src/shared/core.ts";

export async function handleMcpMessage(conductor: Conductor, message: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  const id = message.id ?? null;
  if (message.method.startsWith("notifications/")) return null;
  if (message.method === "initialize") {
    const requested = message.params?.["protocolVersion"];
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
    const name = message.params?.["name"];
    const args = recordOf(message.params?.["arguments"] ?? {});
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
        isRetryable: false,
      };
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify({ error: structured }) }], isError: true },
      };
    }
    try {
      const toolReply = await tool.handler(conductor, args);
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(toolReply ?? null) }], isError: false },
      };
    } catch (error) {
      const structured =
        error instanceof ConductorError
          ? { code: error.code, message: error.message, details: error.details, isRetryable: error.isRetryable }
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
          const message = parseJsonRpcRequest(line);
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
