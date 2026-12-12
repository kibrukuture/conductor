import { z } from "zod";
import { actionTextOf } from "#src/runtime/program/opencode-output.ts";
import type { AgentUpdate, LiveAgent, LiveQuestion } from "#src/runtime/runtime/types.ts";
import { ConductorError, killGroup, parseJson } from "#src/shared/core.ts";

/** The lines of the Agent Client Protocol that Conductor reads. Others are passed over. */
const replyLineSchema = z.object({
  id: z.number(),
  method: z.undefined().optional(),
  result: z.json().optional(),
  error: z.object({ message: z.string(), data: z.json().optional() }).optional(),
});
const textUpdateSchema = z.object({
  sessionUpdate: z.literal("agent_message_chunk"),
  messageId: z.string().optional(),
  content: z.object({ type: z.literal("text"), text: z.string() }),
});
const toolCallSchema = z.object({ sessionUpdate: z.literal("tool_call"), toolCallId: z.string(), name: z.string() });
const toolUpdateSchema = z.object({
  sessionUpdate: z.literal("tool_call_update"),
  toolCallId: z.string(),
  status: z.string().optional(),
  rawInput: z
    .object({ path: z.string().optional(), filePath: z.string().optional(), command: z.string().optional() })
    .optional(),
});
const updateLineSchema = z.object({
  method: z.literal("session/update"),
  params: z.object({
    sessionId: z.string(),
    update: z.discriminatedUnion("sessionUpdate", [textUpdateSchema, toolCallSchema, toolUpdateSchema]),
  }),
});
const sessionSchema = z.object({ sessionId: z.string() });
const turnSchema = z.object({ stopReason: z.string() });

interface Turn {
  readonly onUpdate: (update: AgentUpdate) => void;
  /** The first line about a call names its tool, a later one says what it does. */
  readonly toolNames: Map<string, string>;
  messageId: string;
  text: string;
}

type PromptPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string; readonly data: string }
  | { readonly type: "resource_link"; readonly uri: string; readonly name: string };

interface LiveAgentSpec {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/**
 * One OpenCode program that stays open while the owner talks to it, so only the
 * first message pays for its start, and the answer arrives as it is written.
 * It hangs on this process's pipe: when the chat goes away, so does it.
 */
export function openLiveAgent(spec: LiveAgentSpec): LiveAgent {
  const child = Bun.spawn([...spec.command], {
    cwd: spec.cwd,
    env: { ...spec.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    // Its own process group, so closing it also ends every command it started.
    detached: true,
  });
  const answers = new Map<number, PromiseWithResolvers<unknown>>();
  let lastId = 0;
  let turn: Turn | null = null;
  let isGone = false;

  const sendMessage = async (message: Readonly<Record<string, unknown>>): Promise<void> => {
    await child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    await child.stdin.flush();
  };
  const request = (method: string, params: Readonly<Record<string, unknown>>): Promise<unknown> => {
    if (isGone) return Promise.reject(goneError());
    lastId += 1;
    const answer = Promise.withResolvers<unknown>();
    answers.set(lastId, answer);
    sendMessage({ id: lastId, method, params }).catch(answer.reject);
    return answer.promise;
  };
  const readLine = (text: string): void => {
    const document = parseJson(text);
    const reply = replyLineSchema.safeParse(document);
    if (reply.success) {
      const answer = answers.get(reply.data.id);
      answers.delete(reply.data.id);
      const { error } = reply.data;
      if (error) answer?.reject(new ConductorError("internal", error.message));
      else answer?.resolve(reply.data.result);
      return;
    }
    const line = updateLineSchema.safeParse(document);
    if (line.success && turn) applyEvent(turn, line.data.params.update);
  };
  const reading = readLines(child.stdout, readLine).finally(() => {
    isGone = true;
    for (const answer of answers.values()) answer.reject(goneError());
    answers.clear();
  });
  // Nobody waits for the reader: its end is told to every open question.
  reading.catch(() => undefined);

  const sessionRequest = (async () => {
    const closedFiles = { readTextFile: false, writeTextFile: false };
    await request("initialize", { protocolVersion: 1, clientCapabilities: { fs: closedFiles, terminal: false } });
    return sessionSchema.parse(await request("session/new", { cwd: spec.cwd, mcpServers: [] })).sessionId;
  })();
  // The question that needs it reports a failed start.
  sessionRequest.catch(() => undefined);

  return {
    isOpen: () => !isGone,
    async ask(question: LiveQuestion, onUpdate): Promise<string> {
      const sessionId = await sessionRequest;
      const activeTurn: Turn = { onUpdate, toolNames: new Map(), messageId: "", text: "" };
      turn = activeTurn;
      try {
        const prompt = await promptParts(question);
        const { stopReason } = turnSchema.parse(await request("session/prompt", { sessionId, prompt }));
        if (stopReason === "cancelled") throw new ConductorError("conflict", "stopped");
        if (!activeTurn.text.trim()) throw new ConductorError("internal", `the agent gave no answer (${stopReason})`);
        return activeTurn.text;
      } finally {
        turn = null;
      }
    },
    stop(): void {
      sessionRequest
        .then((sessionId) => sendMessage({ method: "session/cancel", params: { sessionId } }))
        .catch(() => undefined);
    },
    close(): void {
      isGone = true;
      killGroup(child.pid);
    },
  };
}

function goneError(): ConductorError {
  return new ConductorError("internal", "the agent program ended");
}

/** Only the last message is the answer; what the agent says between its steps is shown and replaced. */
function applyEvent(turn: Turn, event: z.infer<typeof updateLineSchema>["params"]["update"]): void {
  if (event.sessionUpdate === "agent_message_chunk") {
    const messageId = event.messageId ?? "";
    turn.text = messageId === turn.messageId ? turn.text + event.content.text : event.content.text;
    turn.messageId = messageId;
    turn.onUpdate({ kind: "text", text: turn.text });
    return;
  }
  if (event.sessionUpdate === "tool_call") {
    turn.toolNames.set(event.toolCallId, event.name);
    return;
  }
  const name = turn.toolNames.get(event.toolCallId);
  if (event.status === "in_progress" && name) {
    turn.onUpdate({ kind: "action", text: actionTextOf(name, event.rawInput ?? {}) });
  }
}

async function promptParts({ text, files }: LiveQuestion): Promise<PromptPart[]> {
  const fileParts = files.map(async (path): Promise<PromptPart> => {
    const file = Bun.file(path);
    if (!file.type.startsWith("image/"))
      return { type: "resource_link", uri: Bun.pathToFileURL(path).href, name: path };
    return { type: "image", mimeType: file.type, data: Buffer.from(await file.arrayBuffer()).toString("base64") };
  });
  return [{ type: "text", text }, ...(await Promise.all(fileParts))];
}

async function readLines(stream: ReadableStream<Uint8Array>, readLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    const lines = (buffer + decoder.decode(chunk, { stream: true })).split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) readLine(line);
  }
}
