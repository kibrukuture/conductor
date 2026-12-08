import type { Conductor } from "#src/engine/service.ts";
import { ConductorError, isRecord, stringList } from "#src/shared/core.ts";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null | undefined;
  method: string;
  params?: Record<string, unknown> | undefined;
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
  handler: (conductor: Conductor, args: Record<string, unknown>) => unknown;
}

export const objectSchema = (
  properties: Record<string, unknown>,
  requiredFields: string[] = [],
): Record<string, unknown> => ({
  type: "object",
  properties,
  required: requiredFields,
  additionalProperties: false,
});

export const str = (description: string): Record<string, unknown> => ({ type: "string", description });
export const num = (description: string): Record<string, unknown> => ({ type: "number", description });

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
  candidate: unknown,
  path = "$",
): ValidationIssue | null {
  const type = typeof schema["type"] === "string" ? schema["type"] : undefined;
  if (type === "object") {
    if (!isRecord(candidate)) {
      return { path, message: "expected object" };
    }
    const object = candidate;
    for (const key of stringList(schema["required"]) ?? []) {
      if (object[key] === undefined) return { path: `${path}.${key}`, message: "is required" };
    }
    const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
    for (const [key, child] of Object.entries(properties)) {
      if (object[key] === undefined) continue;
      if (!isRecord(child)) continue;
      const issue = validateAgainstSchema(child, object[key], `${path}.${key}`);
      if (issue) return issue;
    }
    return null;
  }
  if (type === "array") {
    if (!Array.isArray(candidate)) return { path, message: "expected array" };
    const schemaEntry = isRecord(schema["items"]) ? schema["items"] : undefined;
    if (schemaEntry) {
      for (let i = 0; i < candidate.length; i++) {
        const issue = validateAgainstSchema(schemaEntry, candidate[i], `${path}[${i}]`);
        if (issue) return issue;
      }
    }
    return null;
  }
  if (type === "string" && typeof candidate !== "string") return { path, message: "expected string" };
  if (type === "number" && (typeof candidate !== "number" || Number.isNaN(candidate)))
    return { path, message: "expected number" };
  if (type === "boolean" && typeof candidate !== "boolean") return { path, message: "expected boolean" };
  if (Array.isArray(schema["enum"]) && !schema["enum"].includes(candidate)) {
    return { path, message: `must be one of ${schema["enum"].join(", ")}` };
  }
  return null;
}

/** A JSON-RPC request line, narrowed before it reaches the dispatcher. */
export function parseJsonRpcRequest(line: string): JsonRpcRequest {
  const parsed: unknown = JSON.parse(line);
  if (!isRecord(parsed) || typeof parsed["method"] !== "string") {
    throw new ConductorError("invalid_input", "not a JSON-RPC request");
  }
  const params = isRecord(parsed["params"]) ? parsed["params"] : undefined;
  const id = typeof parsed["id"] === "string" || typeof parsed["id"] === "number" ? parsed["id"] : null;
  return { jsonrpc: "2.0", id, method: parsed["method"], ...(params ? { params } : {}) };
}
