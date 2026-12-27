import { z } from "zod";
import { actionTextOf, toolInputSchema } from "#src/runtime/program/opencode-output.ts";
import type { AgentUpdate, LiveAgent, LiveQuestion, TodoItem } from "#src/runtime/runtime/types.ts";
import { ConductorError, killGroup, parseJson } from "#src/shared/core.ts";

/** The lines of the Agent Client Protocol that Conductor reads. Others are passed over. */
const replyLineSchema = z.object({
  id: z.number(),
  method: z.undefined().optional(),
  result: z.json().optional(),
  error: z.object({ message: z.string(), data: z.json().optional() }).optional(),
});
const contentSchema = z.object({ type: z.literal("text"), text: z.string() });
const textUpdateSchema = z.object({
  sessionUpdate: z.enum(["agent_message_chunk", "agent_thought_chunk"]),
  messageId: z.string().optional(),
  content: contentSchema,
});
const toolCallSchema = z.object({ sessionUpdate: z.literal("tool_call"), toolCallId: z.string(), name: z.string() });
const todoStateSchema = z.enum(["pending", "in_progress", "completed", "cancelled"]);
const toolUpdateSchema = z.object({
  sessionUpdate: z.literal("tool_call_update"),
  toolCallId: z.string(),
  status: z.enum(["pending", "in_progress", "completed", "failed"]).optional(),
  rawInput: toolInputSchema
    .extend({ todos: z.array(z.object({ content: z.string(), status: todoStateSchema })).optional() })
    .optional(),
});
const updateLineSchema = z.object({
  method: z.literal("session/update"),
  params: z.object({
    update: z.union([textUpdateSchema, toolCallSchema, toolUpdateSchema]),
  }),
});
/** Helper agents speak on the same line; this names the one that does. */
const helperLineSchema = z.object({
  params: z.object({
    update: z.object({ _meta: z.object({ "opencode/child-session": z.object({ title: z.string() }) }) }),
  }),
});
const sessionSchema = z.object({ sessionId: z.string() });
const turnSchema = z.object({ stopReason: z.string() });

type SessionEvent = z.infer<typeof updateLineSchema>["params"]["update"];

const TODO_STATES: Readonly<Record<z.infer<typeof todoStateSchema>, TodoItem["state"]>> = {
  pending: "open",
  in_progress: "active",
  completed: "done",
  cancelled: "dropped",
};
/** Some services seal the thinking: one long run of letters that only they can read. */
const SEALED_PATTERN = /^[\w.+/=-]*$/;
/** A message that comes by itself has no end mark; after this long without a word it is complete. */
const LATER_QUIET_MS = 2_500;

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
export function openLiveAgent(spec: LiveAgentSpec, onLater: (update: AgentUpdate) => void): LiveAgent {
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
  const laterEvents = new LaterEvents(onLater);
  const laterTurn = new Turn((event) => laterEvents.handleEvent(event));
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
      // The question is over with this line, also when more lines came with it.
      turn = null;
      const { error } = reply.data;
      if (error) answer?.reject(new ConductorError("internal", error.message));
      else answer?.resolve(reply.data.result);
      return;
    }
    const line = updateLineSchema.safeParse(document);
    if (!line.success) return;
    const helperLine = helperLineSchema.safeParse(document);
    const helperTitle = helperLine.success ? helperLine.data.params.update._meta["opencode/child-session"].title : null;
    (turn ?? laterTurn).read(line.data.params.update, helperTitle);
  };
  const handleEnd = (): void => {
    isGone = true;
    laterEvents.close();
    for (const answer of answers.values()) answer.reject(goneError());
    answers.clear();
  };
  // Nobody waits for the reader: its end, good or bad, is told to every open question.
  void readLines(child.stdout, readLine).then(handleEnd, handleEnd);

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
      const activeTurn = new Turn(onUpdate);
      laterEvents.finish();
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
      // Without a session there is nothing to cancel, and the open question already says why.
      void sessionRequest.then(
        (sessionId) => sendMessage({ method: "session/cancel", params: { sessionId } }),
        () => answers.clear(),
      );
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

/**
 * Reads what the agent sends for one answer. Only the last message is the
 * answer; what it says between its steps is shown and replaced.
 */
class Turn {
  text = "";
  private readonly tellEvent: (update: AgentUpdate) => void;
  /** The first line about a call names its tool, a later one says what it does. */
  private readonly toolNames = new Map<string, string>();
  private messageId = "";
  private thoughtId = "";
  private thoughtText = "";

  constructor(tellEvent: (update: AgentUpdate) => void) {
    this.tellEvent = tellEvent;
  }

  read(event: SessionEvent, helperTitle: string | null): void {
    if (event.sessionUpdate === "tool_call") this.toolNames.set(event.toolCallId, event.name);
    else if (event.sessionUpdate === "tool_call_update") this.readTool(event, helperTitle);
    // A helper's own words go to the agent that asked it.
    else if (helperTitle === null) this.readText(event);
  }

  private readText(event: z.infer<typeof textUpdateSchema>): void {
    const id = event.messageId ?? "";
    const { text } = event.content;
    if (event.sessionUpdate === "agent_thought_chunk") {
      this.thoughtText = id === this.thoughtId ? this.thoughtText + text : text;
      this.thoughtId = id;
      if (!SEALED_PATTERN.test(this.thoughtText)) this.tellEvent({ kind: "thought", text: this.thoughtText });
      return;
    }
    this.text = id === this.messageId ? this.text + text : text;
    this.messageId = id;
    this.tellEvent({ kind: "text", text: this.text });
  }

  private readTool(event: z.infer<typeof toolUpdateSchema>, helperTitle: string | null): void {
    const name = this.toolNames.get(event.toolCallId);
    if (!name || event.status === undefined || event.status === "pending") return;
    if (name === "todowrite") {
      const todoList = event.rawInput?.todos?.map(({ content, status }) => ({
        text: content,
        state: TODO_STATES[status],
      }));
      if (todoList && helperTitle === null) this.tellEvent({ kind: "todo", items: todoList });
      return;
    }
    // Only the line that starts a call says what it is about.
    const actionText = event.rawInput ? actionTextOf(name, event.rawInput) : "";
    const text = actionText && helperTitle !== null ? `${helperTitle}: ${actionText}` : actionText;
    const doneState = event.status === "failed" ? "failed" : "done";
    this.tellEvent({
      kind: "action",
      id: event.toolCallId,
      tool: name,
      text,
      state: event.status === "in_progress" ? "active" : doneState,
    });
  }
}

/** What comes after an answer. A message is passed on when it is complete. */
class LaterEvents {
  private readonly tellEvent: (update: AgentUpdate) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pendingText = "";

  constructor(tellEvent: (update: AgentUpdate) => void) {
    this.tellEvent = tellEvent;
  }

  handleEvent(event: AgentUpdate): void {
    if (event.kind === "thought") return;
    if (event.kind !== "text") {
      this.tellEvent(event);
      return;
    }
    // Texts grow; one that starts anew is the next message.
    if (!event.text.startsWith(this.pendingText)) this.finish();
    this.pendingText = event.text;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.finish(), LATER_QUIET_MS);
  }

  finish(): void {
    this.close();
    const text = this.pendingText;
    this.pendingText = "";
    if (text.trim()) this.tellEvent({ kind: "text", text });
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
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
