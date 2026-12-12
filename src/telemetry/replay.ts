import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { jsonShape } from "#src/runtime/payloads-support.ts";
import type {
  PermissionDecision,
  PromptOptions,
  RunHandle,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  WorkspaceRef,
} from "#src/runtime/runtime.ts";
import { ConductorError, hashString } from "#src/shared/core.ts";

const tapeEntrySchema = z.object({
  seq: z.number(),
  promptHash: z.string(),
  prompt: z.string(),
  eventType: z.string(),
  payload: z.record(z.string(), jsonShape),
});

export type TapeEntry = z.infer<typeof tapeEntrySchema>;

/**
 * Strip generated identifiers so the same plan hashes the same across runs and
 * databases. Everything a replay depends on (step, acceptance, verification)
 * stays in the prompt.
 */
export function normalizePrompt(prompt: string): string {
  return prompt
    .replace(/[0-9A-HJKMNP-TV-Z]{26}/g, "<ULID>")
    .replace(/run-[0-9a-zA-Z:-]+/g, "<RUN>")
    .replace(/fake-run-\d+/g, "<RUN>");
}

export function promptFingerprint(prompt: string): string {
  return hashString(normalizePrompt(prompt));
}

/** Delegates to a runtime and records what each prompt produced. */
export class TapeRecorder implements RuntimeAdapter {
  readonly id: string;
  readonly entries: TapeEntry[] = [];
  createSession?: RuntimeAdapter["createSession"];
  switchModel?: RuntimeAdapter["switchModel"];
  private innerRuntime: RuntimeAdapter;
  private current: { promptHash: string; prompt: string } | null = null;

  constructor(innerRuntime: RuntimeAdapter) {
    this.innerRuntime = innerRuntime;
    this.id = innerRuntime.id;
    if (innerRuntime.createSession) this.createSession = innerRuntime.createSession.bind(innerRuntime);
    if (innerRuntime.switchModel) this.switchModel = innerRuntime.switchModel.bind(innerRuntime);
  }

  listSessions(workspace: WorkspaceRef): Promise<RuntimeSession[]> {
    return this.innerRuntime.listSessions(workspace);
  }

  getSession(id: string): Promise<RuntimeSession> {
    return this.innerRuntime.getSession(id);
  }

  async sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle> {
    const runReply = await this.innerRuntime.sendPrompt(sessionId, prompt, options);
    this.current = { promptHash: promptFingerprint(prompt), prompt };
    return runReply;
  }

  interrupt(sessionId: string): Promise<void> {
    return this.innerRuntime.interrupt(sessionId);
  }

  replyPermission(sessionId: string, requestId: string, decision: PermissionDecision): Promise<void> {
    return this.innerRuntime.replyPermission(sessionId, requestId, decision);
  }

  subscribeEvents(cursor?: string): AsyncIterable<RuntimeEvent> {
    return this.innerRuntime.subscribeEvents(cursor);
  }

  capabilities(): RuntimeCapabilities {
    return this.innerRuntime.capabilities();
  }

  async poll(): Promise<RuntimeEvent[]> {
    const events = this.innerRuntime.poll ? await this.innerRuntime.poll() : [];
    if (this.current) {
      for (const event of events) {
        this.entries.push({
          seq: this.entries.length + 1,
          promptHash: this.current.promptHash,
          prompt: this.current.prompt,
          eventType: event.type,
          payload: event.payload,
        });
      }
    }
    return events;
  }
}

/** Serves a recorded tape back as a runtime, checking every prompt. */
export class TapeReplayer implements RuntimeAdapter {
  readonly id: string;
  private index = 0;
  private pending: TapeEntry[] = [];
  private tapeEntries: TapeEntry[];

  constructor(tapeEntries: TapeEntry[], options: { id?: string } = {}) {
    this.tapeEntries = tapeEntries;
    this.id = options.id ?? "replay";
  }

  listSessions(): Promise<RuntimeSession[]> {
    return Promise.resolve([]);
  }

  getSession(id: string): Promise<RuntimeSession> {
    return Promise.resolve({ id, runtime: this.id, workspaceId: "", status: "idle" });
  }

  async sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle> {
    await Promise.resolve();
    const hash = promptFingerprint(prompt);
    const first = this.tapeEntries[this.index];
    if (!first) throw new ConductorError("conflict", "tape exhausted: the run sent more prompts than were recorded");
    if (first.promptHash !== hash) {
      throw new ConductorError("conflict", "prompt does not match the tape", {
        expected: first.promptHash,
        actual: hash,
        index: this.index,
      });
    }
    const group: TapeEntry[] = [];
    while (this.index < this.tapeEntries.length) {
      const entry = this.tapeEntries[this.index];
      if (!entry || entry.promptHash !== hash) break;
      group.push(entry);
      this.index++;
    }
    this.pending = group;
    return Promise.resolve({
      runtimeRunId: `replay-${first.seq}`,
      sessionId,
      idempotencyKey: options.idempotencyKey,
      startedAt: Date.now(),
    });
  }

  interrupt(): Promise<void> {
    return Promise.resolve();
  }

  replyPermission(): Promise<void> {
    return Promise.resolve();
  }

  async *subscribeEvents(): AsyncIterable<RuntimeEvent> {
    await Promise.resolve();
    // Poll-based, like the recorded runtime.
    yield* [];
  }

  poll(): Promise<RuntimeEvent[]> {
    const group = this.pending;
    this.pending = [];
    return Promise.resolve(
      group.map((entry) => ({
        source: this.id,
        sourceEventId: `replay-${entry.seq}`,
        type: entry.eventType,
        payload: entry.payload,
        receivedAt: Date.now(),
      })),
    );
  }

  capabilities(): RuntimeCapabilities {
    return { approvals: true, questions: true, mcp: true, worktrees: false, streaming: false };
  }

  get remaining(): number {
    return this.tapeEntries.length - this.index;
  }
}

export function saveTape(entries: TapeEntry[], path: string): void {
  writeFileSync(path, JSON.stringify(entries, null, 2));
}

export function loadTape(path: string): TapeEntry[] {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) throw new ConductorError("invalid_input", "tape must be an array");
  const tape = z.array(tapeEntrySchema).safeParse(parsed);
  if (!tape.success) throw new ConductorError("invalid_input", `tape has a malformed entry: ${tape.error.message}`);
  return tape.data;
}
