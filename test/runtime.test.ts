import { describe, expect, test } from "bun:test";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { mustExist } from "#src/shared/core.ts";

describe("fake runtime", () => {
  test("scripts turns and emits normalized events", async () => {
    const runtime = new FakeRuntime();
    runtime.addSession("s1", "ws");
    runtime.scriptSession("s1", [{ outcome: "fail", payload: { error: "boom" } }, { outcome: "ok" }]);
    const handle = await runtime.sendPrompt("s1", "hello", { idempotencyKey: "run-1" });
    expect(handle.idempotencyKey).toBe("run-1");
    const first = await runtime.poll();
    expect(mustExist(first[0], "first[0]").type).toBe("run_failed");
    await runtime.sendPrompt("s1", "again", { idempotencyKey: "run-2" });
    const second = await runtime.poll();
    expect(mustExist(second[0], "second[0]").type).toBe("turn_completed");
  });
});
