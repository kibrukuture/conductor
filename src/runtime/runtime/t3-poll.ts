import { decodeT3Messages, decodeT3Poll } from "#src/runtime/payloads.ts";
import { type McpToolClient, type PendingThreadTurn, TERMINAL_RUN } from "#src/runtime/runtime/t3-contract.ts";
import type { RuntimeEvent, TrackedRun } from "#src/runtime/runtime/types.ts";
import { ConductorError } from "#src/shared/core.ts";

export interface T3PollHost {
  readonly id: string;
  readonly client: McpToolClient;
  readonly pending: Map<string, PendingThreadTurn>;
  readonly now: () => number;
  nextCounter(): number;
}

export async function lastAssistantText(
  client: McpToolClient,
  threadId: string,
  runId?: string,
): Promise<string | undefined> {
  try {
    const entries = decodeT3Messages(
      await client.callTool("t3_thread_read", {
        threadId,
        view: "messages",
        limit: 10,
        runLimit: 1,
        // The default per-item cap truncates long replies, losing the closing fence.
        maxCharsPerItem: 20_000,
      }),
    );
    const assistant = [...entries].reverse().find(
      (item) =>
        item.type === "assistant_message" &&
        typeof item.text === "string" &&
        // A streaming item is incomplete: its closing fence may not exist yet.
        (item.status === undefined || item.status === "completed") &&
        (!runId || item.runId === runId),
    );
    return assistant?.text?.slice(0, 8000);
  } catch {
    return undefined;
  }
}

export async function pollT3(host: T3PollHost, trackedRuns?: TrackedRun[]): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = [];
  // Process memory plus the database: a restarted process still watches
  // runs that another process dispatched.
  const work = new Map<string, PendingThreadTurn & { trackedRuns?: boolean }>(host.pending);
  for (const entry of trackedRuns ?? []) {
    if (!work.has(entry.sessionId)) {
      work.set(entry.sessionId, { idempotencyKey: entry.runId, asked: false, trackedRuns: true });
    }
  }
  for (const [id, pending] of [...work]) {
    let body: ReturnType<typeof decodeT3Poll>;
    try {
      body = decodeT3Poll(await host.client.callTool("t3_thread_read", { threadId: id, limit: 1, runLimit: 1 }));
      pending.failures = 0;
    } catch (error) {
      // Only a thread that is gone ends its run; one that cannot be read now is
      // most likely still working, so it is read again on the next poll.
      const isMissing = error instanceof ConductorError && error.code === "not_found";
      pending.failures = isMissing ? (pending.failures ?? 0) + 1 : 0;
      // A run read from the database starts a new count on every poll.
      if (pending.failures >= 3 || (isMissing && pending.trackedRuns)) {
        events.push({
          source: host.id,
          sourceEventId: `${id}:unreadable:${host.nextCounter()}`,
          type: "run_failed",
          payload: {
            sessionId: id,
            runtimeSessionId: id,
            idempotencyKey: pending.idempotencyKey,
            error: `thread is unreadable: ${String(error)}`,
            runtimeFailure: "thread_missing",
          },
          receivedAt: host.now(),
        });
        host.pending.delete(id);
      }
      continue;
    }
    const thread = body.thread;
    if (!thread) continue;
    const status = thread.status;
    const run = body.recentRuns?.[0];
    const runId = run?.runId ?? thread.latestRunId;
    const base = { sessionId: id, runtimeSessionId: id, idempotencyKey: pending.idempotencyKey };
    const dedupe = `${id}:${status}:${runId ?? thread.updatedAt ?? host.nextCounter()}`;
    // Ignore the state the thread was already in when we sent the prompt.
    // A tracked run has no baseline: it is already running in the database.
    if (!pending.trackedRuns && runId === pending.baselineRunId) continue;
    if (status === "completed" && (!run || TERMINAL_RUN.has(run.status ?? ""))) {
      // T3 can report a run complete a moment before its reply is readable.
      // Wait a few polls rather than emitting a summary with no content.
      let summary = await lastAssistantText(host.client, id, run?.runId);
      if (!summary) {
        pending.misses = (pending.misses ?? 0) + 1;
        if (pending.misses < 3) continue;
        summary = await lastAssistantText(host.client, id, undefined);
      }
      events.push({
        source: host.id,
        sourceEventId: dedupe,
        type: "turn_completed",
        payload: { ...base, summary: summary ?? "thread completed" },
        receivedAt: host.now(),
      });
      host.pending.delete(id);
    } else if (status === "interrupted" || status === "cancelled") {
      // A steer or an operator stop is not a failed attempt. Emit the distinct
      // type so the engine hands the attempt back instead of counting it.
      events.push({
        source: host.id,
        sourceEventId: dedupe,
        type: "run_interrupted",
        payload: { ...base, reason: `thread ${status}` },
        receivedAt: host.now(),
      });
      host.pending.delete(id);
    } else if (status === "failed" || run?.status === "failed") {
      events.push({
        source: host.id,
        sourceEventId: dedupe,
        type: "run_failed",
        // The provider broke the turn off; that says nothing about the work.
        payload: { ...base, error: `thread ${status}`, runtimeFailure: "turn_broken" },
        receivedAt: host.now(),
      });
      host.pending.delete(id);
    } else if ((thread.pendingRequestCount ?? 0) > 0 && !pending.asked) {
      pending.asked = true;
      events.push({
        source: host.id,
        sourceEventId: `${id}:question:${thread.pendingRequestCount}:${host.nextCounter()}`,
        type: "question_asked",
        payload: { ...base, question: "T3 thread is waiting for an answer" },
        receivedAt: host.now(),
      });
    }
  }
  return events;
}
