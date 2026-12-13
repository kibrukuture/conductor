import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCodeProgram } from "#src/runtime/program/opencode-program.ts";
import type { AgentUpdate } from "#src/runtime/runtime/types.ts";
import { messageOf } from "#src/shared/core.ts";

const rootDirs: string[] = [];
afterEach(() => {
  for (const dir of rootDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for `opencode acp` that remembers what it was asked. */
const AGENT_SOURCE = `
let count = 0; let waitingId = null;
const helper = { "opencode/child-session": { id: "h", title: "Newest Bun" } };
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (body) => send({ method: "session/update", params: { sessionId: "s", update: body } });
const say = (messageId, text) => update({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
for await (const line of console) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "session/new") send({ id, result: { sessionId: "s" } });
  if (method === "session/cancel") send({ id: waitingId, result: { stopReason: "cancelled" } });
  if (method !== "session/prompt") continue;
  count += 1;
  const { text } = params.prompt[0];
  if (text === "die") process.exit(1);
  if (text === "later") {
    update({ sessionUpdate: "agent_thought_chunk", messageId: "t0", content: { type: "text", text: "rt1.0.c2VhbGVk" } });
    update({ sessionUpdate: "agent_thought_chunk", messageId: "t1", content: { type: "text", text: "Two " } });
    update({ sessionUpdate: "agent_thought_chunk", messageId: "t1", content: { type: "text", text: "parts." } });
    update({ sessionUpdate: "tool_call", toolCallId: "t", name: "todowrite" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "in_progress", rawInput: { todos: [{ content: "Look", status: "in_progress" }] } });
    say("c", "Asked.");
    send({ id, result: { stopReason: "end_turn" } });
    update({ sessionUpdate: "tool_call", toolCallId: "s", name: "websearch", _meta: helper });
    update({ sessionUpdate: "tool_call_update", toolCallId: "s", status: "in_progress", rawInput: { query: "bun" }, _meta: helper });
    update({ sessionUpdate: "tool_call_update", toolCallId: "s", status: "failed", _meta: helper });
    update({ sessionUpdate: "agent_message_chunk", messageId: "x", content: { type: "text", text: "inner" }, _meta: helper });
    say("d", "Bun is "); say("d", "new.");
    continue;
  }
  if (text === "wait") { waitingId = id; say("w", "wait"); continue; }
  say("a", "Let me look.");
  update({ sessionUpdate: "tool_call", toolCallId: "c", name: "read", title: "Read" });
  update({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "in_progress", title: "notes.md", rawInput: { path: "notes.md" } });
  say("b", "Question "); say("b", String(count));
  send({ id, result: { stopReason: "end_turn" } });
}`;

function openAgent(onLater: (update: AgentUpdate) => void = () => undefined) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "live-agent-")));
  rootDirs.push(root);
  const projectPath = join(root, "project");
  mkdirSync(projectPath);
  const bin = join(root, "opencode");
  writeFileSync(join(root, "agent.ts"), AGENT_SOURCE);
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${join(root, "agent.ts")}"\n`);
  chmodSync(bin, 0o755);
  const provider = { id: "local", baseUrl: "http://127.0.0.1:9/v1", contextLimit: 1000, outputLimit: 100 };
  return new OpenCodeProgram({
    settings: () => ({ bin, model: "local/small", provider }),
    projectPath,
    stateDir: join(root, "state"),
    limitMs: 20_000,
    wrapCommand: (_profilePath, args) => [...args],
  }).openLiveAgent({ readPaths: [], writePaths: [], keptPaths: [] }, onLater);
}

test("one program answers every question, shows what it does, and can be stopped", async () => {
  const agent = openAgent();
  try {
    const updates: AgentUpdate[] = [];
    const ask = (text: string) => agent.ask({ text, files: [] }, (update) => updates.push(update));
    expect(await ask("first")).toBe("Question 1");
    expect(updates).toEqual([
      { kind: "text", text: "Let me look." },
      { kind: "action", id: "c", tool: "read", text: "Read notes.md", state: "active" },
      { kind: "text", text: "Question " },
      { kind: "text", text: "Question 1" },
    ]);
    const stopped = agent.ask({ text: "wait", files: [] }, () => agent.stop()).catch(messageOf);
    expect(await stopped).toBe("stopped");
    expect(await ask("after")).toBe("Question 3");
    expect(await ask("die").catch(messageOf)).toBe("the agent program ended");
    expect(await ask("gone").catch(messageOf)).toBe("the agent program ended");
  } finally {
    agent.close();
  }
}, 20_000);

test("thinking, the plan and what helpers find later are told as they are", async () => {
  const laterUpdates: AgentUpdate[] = [];
  const told = Promise.withResolvers<void>();
  const agent = openAgent((update) => {
    laterUpdates.push(update);
    if (update.kind === "text") told.resolve();
  });
  try {
    const updates: AgentUpdate[] = [];
    expect(await agent.ask({ text: "later", files: [] }, (update) => updates.push(update))).toBe("Asked.");
    // The sealed thinking of the first message is not shown.
    expect(updates).toEqual([
      { kind: "thought", text: "Two " },
      { kind: "thought", text: "Two parts." },
      { kind: "todo", items: [{ text: "Look", state: "active" }] },
      { kind: "text", text: "Asked." },
    ]);
    await told.promise;
    expect(laterUpdates).toEqual([
      { kind: "action", id: "s", tool: "websearch", text: "Newest Bun: Searched the web: bun", state: "active" },
      { kind: "action", id: "s", tool: "websearch", text: "", state: "failed" },
      { kind: "text", text: "Bun is new." },
    ]);
  } finally {
    agent.close();
  }
}, 20_000);
