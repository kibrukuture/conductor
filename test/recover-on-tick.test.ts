import { describe, expect, test } from "bun:test";
import { T3CliAdapter } from "#src/runtime/t3-cli.ts";

interface FakeThread {
  status: string;
  latestRunId?: string;
  messages?: { role: string; text: string }[];
}

/**
 * The CLI adapter reads a thread with `t3 thread show <id> --json`. The runner
 * is a seam, so these tests exercise the restart path without a live T3 server.
 */
function adapterFor(state: { thread?: FakeThread }): T3CliAdapter {
  return new T3CliAdapter({
    projectPath: process.cwd(),
    bin: "t3",
    runner: async (args) => {
      await Promise.resolve();
      const id = args[3];
      if (!state.thread) return { stdout: "", stderr: "Thread missing is no longer available.", exitCode: 1 };
      return {
        stdout: JSON.stringify({
          thread: {
            threadId: id,
            status: state.thread.status,
            latestRunId: state.thread.latestRunId,
            updatedAt: "2026-12-07T00:00:00Z",
          },
          messages: state.thread.messages ?? [],
        }),
        stderr: "",
        exitCode: 0,
      };
    },
  });
}

describe("recover on tick", () => {
  test("a tracked run whose thread is idle emits a failure, never silence", async () => {
    const adapter = adapterFor({ thread: { status: "idle", latestRunId: "run:x" } });
    const events = await adapter.poll([{ sessionId: "thread-1", runId: "run-1", runtimeRunId: "run:x" }]);
    expect(events.length).toBe(1);
    expect(events[0]?.type).toBe("run_failed");
    expect(events[0]?.payload["sessionId"]).toBe("thread-1");
    expect(events[0]?.payload["error"]).toContain("idle");
  });

  test("a busy tracked run is watched and completes on a later poll", async () => {
    const state: { thread?: FakeThread } = { thread: { status: "busy", latestRunId: "run:y" } };
    const adapter = adapterFor(state);
    const trackedRuns = [{ sessionId: "thread-2", runId: "run-2", runtimeRunId: "run:y" }];
    expect(await adapter.poll(trackedRuns)).toEqual([]);
    state.thread = {
      status: "completed",
      latestRunId: "run:y",
      messages: [{ role: "assistant", text: "done" }],
    };
    const events = await adapter.poll(trackedRuns);
    expect(events.some((event) => event.type === "turn_completed")).toBe(true);
    expect(events[0]?.payload["idempotencyKey"]).toBe("tracked:run-2");
  });

  test("a tracked thread that is gone fails the run instead of waiting", async () => {
    const adapter = adapterFor({});
    const events = await adapter.poll([{ sessionId: "missing", runId: "run-3" }]);
    expect(events.length).toBe(1);
    expect(events[0]?.type).toBe("run_failed");
    expect(events[0]?.payload["error"]).toContain("unavailable");
  });
});
