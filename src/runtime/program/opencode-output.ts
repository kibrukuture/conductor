import { z } from "zod";
import type { AgentAction } from "#src/runtime/runtime/types.ts";
import { sourceTitle, toolTitle } from "#src/runtime/toolbox/tool-source.ts";
import { parseJson } from "#src/shared/core.ts";

/** The lines of `opencode run --format json` that Conductor reads. Others are passed over. */
const textLineSchema = z.object({
  type: z.literal("text"),
  part: z.object({ messageID: z.string(), text: z.string() }),
});

const errorLineSchema = z.object({
  type: z.literal("error"),
  error: z.object({
    type: z.string().optional(),
    name: z.string().optional(),
    message: z.string().optional(),
    data: z.object({ message: z.string().optional() }).optional(),
  }),
});

const lineSchema = z.discriminatedUnion("type", [textLineSchema, errorLineSchema]);

/** What the owner is shown of a tool call. */
export const toolInputSchema = z.object({
  path: z.string().optional(),
  filePath: z.string().optional(),
  command: z.string().optional(),
  query: z.string().optional(),
  url: z.string().optional(),
  pattern: z.string().optional(),
  description: z.string().optional(),
  tool: z.string().optional(),
});

const toolLineSchema = z.object({
  type: z.literal("tool_use"),
  timestamp: z.number(),
  part: z.object({
    tool: z.string(),
    state: z.object({
      input: toolInputSchema,
    }),
  }),
});

const TOOL_WORDS: Readonly<Record<string, string>> = {
  read: "Read",
  edit: "Edited",
  write: "Wrote",
  patch: "Edited",
  multiedit: "Edited",
  shell: "Ran",
  bash: "Ran",
  grep: "Searched the code",
  glob: "Looked for files",
  list: "Looked through the files",
  webfetch: "Read a web page",
  websearch: "Searched the web",
  subagent: "Asked a helper",
  todowrite: "Updated the plan",
};

/** The last thing the agent finished, or null when `output` holds none. */
export function readLastAction(output: string): AgentAction | null {
  for (const text of output.split("\n").toReversed()) {
    if (!text.startsWith('{"type":"tool_use"')) continue;
    const line = toolLineSchema.safeParse(parseJson(text));
    if (!line.success) continue;
    const { tool, state } = line.data.part;
    return { text: actionTextOf(tool, state.input), at: line.data.timestamp };
  }
  return null;
}

/** One step of the agent in words the owner reads. */
export function actionTextOf(tool: string, input: z.infer<typeof toolInputSchema>): string {
  const path = input.path ?? input.filePath;
  const word = TOOL_WORDS[tool] ?? `Used ${tool}`;
  if (tool === "toolbox_find") return `Opened the toolbox: ${input.query ?? ""}`;
  if (tool === "toolbox_use" && input.tool) return usedText(input.tool);
  if (tool === "webfetch" && input.url) return `Read ${input.url}`;
  const detail = tool === "subagent" ? input.description : (input.query ?? input.pattern);
  if (detail && !input.command) return `${word}: ${detail}`;
  const isOnPath = word === "Read" || word === "Edited" || word === "Wrote";
  const target = input.command ?? (isOnPath && path ? path : "");
  // Agents go to their folder in every command; what they do there is what counts.
  const shownText = inProject(target).replace(/^cd \S*\s*(?:&&|;)\s*/, "");
  return `${word} ${shownText}`.trim();
}

/** `slack.slack_search_public` is "Used Slack: search public". */
function usedText(id: string): string {
  const [source = "", ...names] = id.split(".");
  return `Used ${sourceTitle(source)}: ${toolTitle(source, names.join("."))}`;
}

/** Paths as the owner knows them, without the plan's own working copy in front. */
function inProject(text: string): string {
  return text.replace(/\S*\/worktrees\/[^/\s]+-[0-9a-f]{16}\/[^/\s]+\/[^/\s]+\/?/g, "");
}

export interface OpenCodeOutput {
  /** The agent's last message in full: the planner parses this exact text. */
  readonly reply: string;
  readonly error: string | null;
}

export function readOpenCodeOutput(output: string): OpenCodeOutput {
  let messageId = "";
  let reply = "";
  let error: string | null = null;
  for (const text of output.split("\n")) {
    if (!text.startsWith("{")) continue;
    const line = lineSchema.safeParse(parseJson(text));
    if (!line.success) continue;
    const entry = line.data;
    if (entry.type === "text") {
      reply = entry.part.messageID === messageId ? `${reply}\n${entry.part.text}` : entry.part.text;
      messageId = entry.part.messageID;
      // The provider answered again after an error, so the turn went on.
      error = null;
    } else {
      const { type, name, message, data } = entry.error;
      error = [type ?? name, message ?? data?.message].filter(Boolean).join(": ") || "unnamed error";
    }
  }
  return { reply, error };
}
