import type { Conductor } from "#src/engine/service.ts";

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

export const objectSchema = (
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> => ({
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
  candidate: unknown,
  path = "$",
): ValidationIssue | null {
  const type = schema.type as string | undefined;
  if (type === "object") {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
      return { path, message: "expected object" };
    }
    const object = candidate as Record<string, unknown>;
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
    if (!Array.isArray(candidate)) return { path, message: "expected array" };
    const schemaEntry = schema.items as Record<string, unknown> | undefined;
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
  if (Array.isArray(schema.enum) && !schema.enum.includes(candidate)) {
    return { path, message: `must be one of ${schema.enum.join(", ")}` };
  }
  return null;
}
