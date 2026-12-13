import { z } from "zod";
import type { ReplyPart, ToolReply } from "#src/runtime/toolbox/tool-link.ts";
import { sourceTitle } from "#src/runtime/toolbox/tool-source.ts";
import type { FoundTool, Toolbox } from "#src/runtime/toolbox/toolbox.ts";
import { messageOf } from "#src/shared/core.ts";

/** Where the agent finds the toolbox, and the word that lets it in there. */
export interface ToolTarget {
  readonly url: string;
  readonly token: string;
}

const callSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.json()).optional(),
});
const toolCallSchema = z.object({ name: z.string(), arguments: z.record(z.string(), z.json()).default({}) });
const findInputSchema = z.object({ query: z.string().default(""), service: z.string().optional() });
const useInputSchema = z.object({ tool: z.string(), input: z.record(z.string(), z.json()).default({}) });

const PROTOCOL_VERSION = "2025-06-18";
const DESCRIPTION_LIMIT = 1_500;
const REPLY_LIMIT = 60_000;
const NAME_LIMIT = 400;

/**
 * The toolbox as one small service on this machine, in the protocol agents
 * speak. The agent sees two tools, however many services there are: look one
 * up, and use it. It never gets an address or a key.
 */
export function openToolGate(toolbox: Toolbox): { readonly target: ToolTarget; readonly close: () => void } {
  const token = crypto.randomUUID();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // The owner may take a while to say yes.
    idleTimeout: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response("", { status: 401 });
      if (request.method !== "POST") return new Response("", { status: 405 });
      const call = callSchema.safeParse(await request.json().catch(() => null));
      if (!call.success) return new Response("", { status: 400 });
      const { id, method, params } = call.data;
      if (id === undefined) return new Response(null, { status: 202 });
      const reply = await answerCall(toolbox, method, params ?? {}, request.signal);
      return Response.json({ jsonrpc: "2.0", id, ...reply });
    },
  });
  server.unref();
  return {
    target: { url: `http://127.0.0.1:${server.port}/`, token },
    close: () => void server.stop(true),
  };
}

type Fields = Readonly<Record<string, unknown>>;
type Answer = { readonly result: Fields } | { readonly error: { readonly code: number; readonly message: string } };

async function answerCall(
  toolbox: Toolbox,
  method: string,
  params: Readonly<Record<string, z.core.util.JSONType>>,
  signal: AbortSignal,
): Promise<Answer> {
  switch (method) {
    case "initialize":
      return {
        result: {
          protocolVersion: params["protocolVersion"] ?? PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "conductor-toolbox", version: "1.0.0" },
        },
      };
    case "ping":
      return { result: {} };
    case "tools/list":
      return { result: { tools: toolFacts(toolbox) } };
    case "tools/call": {
      const call = toolCallSchema.safeParse(params);
      if (!call.success) return { error: { code: -32_602, message: "a tool call needs a name" } };
      return { result: await answerTool(toolbox, call.data, signal) };
    }
    default:
      return { error: { code: -32_601, message: `unknown method ${method}` } };
  }
}

function toolFacts(toolbox: Toolbox): Fields[] {
  const names = toolbox.usableTools().map(({ id }) => id);
  const restCount = names.length - NAME_LIMIT;
  const nameText = [...names.slice(0, NAME_LIMIT), ...(restCount > 0 ? [`and ${restCount} more`] : [])].join(", ");
  return [
    {
      name: "find",
      description: `Looks up tools of the owner's connected services, with what each needs. Always look a tool up before you use it. All tools: ${nameText}`,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "The name of a tool, or words for what you want to do" },
          service: { type: "string", description: "Only this service, such as the part before the dot" },
        },
        required: ["query"],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "use",
      description:
        "Uses one tool of a connected service. What changes, sends or buys something is shown to the owner first, so use it only for what the owner asked for.",
      inputSchema: {
        type: "object",
        properties: {
          tool: { type: "string", description: "The full name, such as slack.slack_send_message" },
          input: { type: "object", description: "What the tool needs, as `find` described it" },
        },
        required: ["tool", "input"],
      },
    },
  ];
}

async function answerTool(
  toolbox: Toolbox,
  call: z.infer<typeof toolCallSchema>,
  signal: AbortSignal,
): Promise<Fields> {
  try {
    if (call.name === "find") {
      const { query, service } = findInputSchema.parse(call.arguments);
      return textReply(foundText(toolbox.find(query, service)), false);
    }
    const { tool, input } = useInputSchema.parse(call.arguments);
    return toolReply(await toolbox.use(tool, input, signal));
  } catch (error) {
    return textReply(error instanceof z.ZodError ? z.prettifyError(error) : messageOf(error), true);
  }
}

function foundText(tools: readonly FoundTool[]): string {
  if (tools.length === 0) return "No connected service has such a tool. Use your own tools, or say what is missing.";
  return tools
    .map(({ id, fact }) => {
      const service = sourceTitle(id.slice(0, id.indexOf(".")));
      const noteText = fact.isReading ? "" : "\nThe owner is asked before it runs.";
      const schemaText = JSON.stringify(fact.inputSchema);
      return `## ${id} (${service})\n${fact.description.slice(0, DESCRIPTION_LIMIT)}${noteText}\nInput: ${schemaText}`;
    })
    .join("\n\n");
}

function textReply(text: string, isError: boolean): Fields {
  return { content: [{ type: "text", text }], isError };
}

function toolReply({ parts, hasFailed }: ToolReply): Fields {
  return { content: parts.map(shortPart), isError: hasFailed };
}

/** An export of a whole account would push everything else out of the conversation. */
function shortPart(part: ReplyPart): ReplyPart {
  if (part.type !== "text" || part.text.length <= REPLY_LIMIT) return part;
  const cutCount = part.text.length - REPLY_LIMIT;
  return {
    type: "text",
    text: `${part.text.slice(0, REPLY_LIMIT)}\n[${cutCount} more letters cut; ask for less at a time]`,
  };
}
