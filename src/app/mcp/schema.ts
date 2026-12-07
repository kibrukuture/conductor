import type { Conductor } from "../../engine/service";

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

export const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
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
