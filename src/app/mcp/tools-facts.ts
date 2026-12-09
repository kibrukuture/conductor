import { callTool } from "#src/app/mcp/call-tool.ts";
import { type McpTool, num, objectSchema, str } from "#src/app/mcp/schema.ts";
import { FACT_SCOPE_LIST } from "#src/capabilities/facts/index.ts";

export const FACT_TOOLS: McpTool[] = [
  {
    name: "conductor_fact_publish",
    description: "Publish a versioned fact with evidence. A replay of the same author, subject and version is a no-op.",
    inputSchema: objectSchema(
      {
        author: str("Author id"),
        scope: { type: "string", enum: [...FACT_SCOPE_LIST] },
        subject: str("Stable subject"),
        claim: str("The claim"),
        evidence: { type: "array", description: "Evidence entries", items: { type: "object" } },
        confidence: num("0 to 1"),
        version: num("Positive integer; the next version when omitted"),
        supersedes: str("Fact id this version supersedes"),
      },
      ["author", "scope", "subject", "claim"],
    ),
    handler: (c, a) => callTool(c, "conductor_fact_publish", a),
  },
  {
    name: "conductor_fact_list",
    description: "List the facts visible at a scope, optionally filtered by subject.",
    inputSchema: objectSchema({
      scope: { type: "string", enum: [...FACT_SCOPE_LIST] },
      subject: str("Subject"),
    }),
    handler: (c, a) => callTool(c, "conductor_fact_list", a),
  },
];
