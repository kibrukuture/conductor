import { describe, expect, test } from "bun:test";
import { readTape } from "#src/capabilities/events/index.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

describe("compaction tape scope", () => {
  test("two sessions on one runtime keep separate tapes", () => {
    const ctx = makeCtx({ attach: true });
    const second = ctx.conductor.ensureSession({ workspaceId: ctx.workspaceId, runtimeSessionId: "rt-2" });
    ctx.conductor.attachSession(second.id, "tester");

    ctx.conductor.ingestRuntimeEvent({
      source: "opencode",
      sourceEventId: "a1",
      type: "turn_completed",
      payload: { sessionId: "rt-1", summary: "alpha" },
      receivedAt: ctx.clock.now(),
    });
    ctx.conductor.ingestRuntimeEvent({
      source: "opencode",
      sourceEventId: "b1",
      type: "turn_completed",
      payload: { sessionId: "rt-2", summary: "beta" },
      receivedAt: ctx.clock.now() + 1,
    });

    expect(readTape(ctx.db, ctx.sessionId).map((item) => item.text)).toEqual(["alpha"]);
    expect(readTape(ctx.db, second.id).map((item) => item.text)).toEqual(["beta"]);
  });
});
