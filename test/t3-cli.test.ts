import { describe, expect, test } from "bun:test";
import { type CliResult, type CliRunner, T3CliAdapter } from "#src/runtime/t3-cli.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";
import { rejectionOf } from "#test/helpers.ts";

function runner(handler: (args: string[]) => CliResult): { run: CliRunner; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async (args) => {
      await Promise.resolve();
      calls.push(args);
      return handler(args);
    },
  };
}

const ok = (value: unknown): CliResult => ({ stdout: JSON.stringify(value), stderr: "", exitCode: 0 });

describe("t3 cli adapter", () => {
  test("only a thread that is gone ends its run; one it cannot read now is read again", async () => {
    let isReadable = false;
    const fake = runner((args) =>
      args.includes("show")
        ? isReadable
          ? ok({ thread: { status: "completed" }, messages: [{ role: "assistant", text: "done" }] })
          : { stdout: "", stderr: args.includes("th-gone") ? "thread not found" : "connection reset", exitCode: 1 }
        : ok([]),
    );
    const adapter = new T3CliAdapter({ projectPath: "/tmp/p", runner: fake.run });
    const events = await adapter.poll([
      { runId: "run-1", sessionId: "th-gone" },
      { runId: "run-2", sessionId: "th-flaky" },
    ]);
    expect(events.map((event) => [event.type, event.payload["sessionId"], event.payload["runtimeFailure"]])).toEqual([
      ["run_failed", "th-gone", "thread_missing"],
    ]);
    // The work the flaky thread finished meanwhile is not lost.
    isReadable = true;
    const later = await adapter.poll([{ runId: "run-2", sessionId: "th-flaky" }]);
    expect(later.map((event) => [event.type, event.payload["sessionId"]])).toEqual([["turn_completed", "th-flaky"]]);
  });

  test("a folder T3 does not know yet is added as a project, then the thread starts", async () => {
    let isAdded = false;
    const fake = runner((args) => {
      if (args.includes("add")) {
        isAdded = true;
        return { stdout: "Added project p-1 (p) at /tmp/p.", stderr: "", exitCode: 0 };
      }
      return isAdded
        ? ok({ threadId: "th-1" })
        : { stdout: "", stderr: "No T3 Code project matches '/tmp/p'. Pass a project id.", exitCode: 1 };
    });
    const adapter = new T3CliAdapter({ projectPath: "/tmp/p", runner: fake.run });
    expect((await adapter.createSession({ id: "ws", rootPath: "/tmp/p" })).id).toBe("th-1");
    expect(fake.calls.map((call) => call.slice(1, 3).join(" "))).toEqual([
      "thread start",
      "project add",
      "thread start",
    ]);
  });

  test("a turn the provider broke off is a runtime failure and carries the provider's reason", async () => {
    const fake = runner(() =>
      ok({ thread: { status: "failed" }, messages: [{ role: "assistant", text: "API Error: 400 no such model" }] }),
    );
    const adapter = new T3CliAdapter({ projectPath: "/tmp/p", runner: fake.run });
    const [event] = await adapter.poll([{ runId: "run-1", sessionId: "th-1" }]);
    expect(event?.payload["runtimeFailure"]).toBe("turn_broken");
    expect(event?.payload["error"]).toContain("no such model");
  });

  test("an unknown project means T3 is up and has no threads, not that T3 is down", async () => {
    const fake = runner(() => ({ stdout: "", stderr: "No T3 Code project matches '/tmp/p'.", exitCode: 1 }));
    const adapter = new T3CliAdapter({ projectPath: "/tmp/p", runner: fake.run });
    expect(await adapter.listSessions({ id: "ws", rootPath: "/tmp/p" })).toEqual([]);
    expect(fake.calls[0]?.join(" ")).toContain("--project /tmp/p");
  });

  test("lists threads", async () => {
    const fake = runner(() => ok([{ threadId: "th-1", title: "one", status: "running" }]));
    const adapter = new T3CliAdapter({ projectPath: "/tmp/p", runner: fake.run });
    const sessions = await adapter.listSessions({ id: "ws", rootPath: "/tmp/p" });
    expect(mustExist(sessions[0], "sessions[0]").id).toBe("th-1");
    expect(mustExist(sessions[0], "sessions[0]").status).toBe("busy");
    expect(fake.calls[0]).toContain("--log-level");
  });

  test("starts a thread and polls it to completion", async () => {
    let shows = 0;
    const fake = runner((args) => {
      if (args.includes("start")) return ok({ threadId: "11111111-1111-1111-1111-111111111111" });
      if (args.includes("show")) {
        shows++;
        return ok({
          thread: { threadId: "11111111-1111-1111-1111-111111111111", status: shows === 1 ? "running" : "completed" },
          messages: [{ role: "assistant", text: "done" }],
        });
      }
      return ok({});
    });
    const adapter = new T3CliAdapter({ projectPath: "/tmp/p", runner: fake.run });
    const handle = await adapter.sendPrompt("", "do the work", { idempotencyKey: "run-1" });
    expect(handle.runtimeRunId).toBe("11111111-1111-1111-1111-111111111111");
    expect(fake.calls[0]).toContain("start");

    expect(await adapter.poll()).toEqual([]);
    const events = await adapter.poll();
    expect(mustExist(events[0], "events[0]").type).toBe("turn_completed");
    expect(mustExist(events[0], "events[0]").payload["idempotencyKey"]).toBe("run-1");
    expect(mustExist(events[0], "events[0]").payload["summary"]).toBe("done");
    expect(await adapter.poll()).toEqual([]);
  });

  test("sends to an existing thread instead of starting one", async () => {
    const fake = runner((args) => {
      if (args.includes("send")) return ok({ threadId: args[3] });
      return ok({ thread: { status: "running" } });
    });
    const adapter = new T3CliAdapter({ projectPath: "/tmp/p", runner: fake.run });
    await adapter.sendPrompt("22222222-2222-2222-2222-222222222222", "next", { idempotencyKey: "run-2" });
    const sendCall = mustExist(
      fake.calls.find((call) => call.includes("send")),
      "fake.calls.find((call) => call.includes( send ))",
    );
    expect(sendCall).toBeDefined();
    expect(fake.calls[0]).toContain("show"); // baseline read
    expect(fake.calls[0]).not.toContain("start");
  });

  test("maps a failed thread to run_failed", async () => {
    const fake = runner((args) => {
      if (args.includes("start")) return ok({ threadId: "33333333-3333-3333-3333-333333333333" });
      return ok({ thread: { status: "failed" } });
    });
    const adapter = new T3CliAdapter({ projectPath: "/tmp/p", runner: fake.run });
    await adapter.sendPrompt("", "work", { idempotencyKey: "run-3" });
    const events = await adapter.poll();
    expect(mustExist(events[0], "events[0]").type).toBe("run_failed");
  });

  test("emits a question once when the thread waits for an answer", async () => {
    const fake = runner((args) => {
      if (args.includes("start")) return ok({ threadId: "44444444-4444-4444-4444-444444444444" });
      return ok({ thread: { status: "waiting", pendingRequestCount: 1 } });
    });
    const adapter = new T3CliAdapter({ projectPath: "/tmp/p", runner: fake.run });
    await adapter.sendPrompt("", "work", { idempotencyKey: "run-4" });
    expect(mustExist((await adapter.poll())[0], "(await adapter.poll())[0]").type).toBe("question_asked");
    expect(await adapter.poll()).toEqual([]);
  });

  test("a non-zero exit becomes a retryable conductor error", async () => {
    const fake = runner(() => ({ stdout: "", stderr: "boom", exitCode: 1 }));
    const adapter = new T3CliAdapter({ projectPath: "/tmp/p", runner: fake.run });
    const failure = await rejectionOf(adapter.listSessions({ id: "ws", rootPath: "/tmp/p" }));
    expect(failure).toBeInstanceOf(ConductorError);
  });
});
