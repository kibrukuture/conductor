import { describe, expect, test } from "bun:test";
import {
  activeCampaignForSession,
  createCampaign,
  updateCampaign,
} from "#src/capabilities/campaigns/index.ts";
import type { CampaignRow } from "#src/capabilities/campaigns/index.ts";
import { ConductorError, isRecord } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

function start(ctx: TestCtx, goal: string): CampaignRow {
  return ctx.conductor.startCampaign({
    workspaceId: ctx.workspaceId,
    sessionId: ctx.sessionId,
    goal,
  });
}

describe("one active campaign per session", () => {
  test("the second start is refused with the owner campaign id", () => {
    const ctx = makeCtx({ attach: true });
    const first = start(ctx, "first");
    expect(first.status).toBe("active");

    let error: unknown = null;
    try {
      start(ctx, "second");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConductorError);
    if (!(error instanceof ConductorError)) throw new Error("expected a ConductorError");
    expect(error.code).toBe("conflict");
    expect(error.message).toContain(first.id);
    const detail = error.details;
    expect(isRecord(detail)).toBe(true);
    if (!isRecord(detail)) throw new Error("expected error details");
    expect(detail["ownerCampaignId"]).toBe(first.id);
  });

  test("another session may run its own campaign", () => {
    const ctx = makeCtx({ attach: true });
    start(ctx, "first");
    ctx.runtime.addSession("rt-2", "ws");
    const other = ctx.conductor.ensureSession({ workspaceId: ctx.workspaceId, runtimeSessionId: "rt-2" });
    const second = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: other.id,
      goal: "other",
    });
    expect(second.session_id).toBe(other.id);
    expect(second.status).toBe("active");
  });

  test("stopping the campaign frees the session", () => {
    const ctx = makeCtx({ attach: true });
    const first = start(ctx, "first");
    ctx.conductor.stopCampaign(first.id, "done with it");
    const second = start(ctx, "second");
    expect(second.id).not.toBe(first.id);
    expect(activeCampaignForSession(ctx.db, ctx.sessionId)?.id).toBe(second.id);
  });

  test("a paused campaign does not hold the session", () => {
    const ctx = makeCtx({ attach: true });
    const first = start(ctx, "first");
    updateCampaign(ctx.db, first.id, { status: "paused" }, ctx.clock.now());
    const second = start(ctx, "second");
    expect(second.status).toBe("active");
    expect(activeCampaignForSession(ctx.db, ctx.sessionId)?.id).toBe(second.id);
  });
});

describe("the database enforces the lock", () => {
  test("a direct second active insert violates the partial unique index", () => {
    const ctx = makeCtx({ attach: true });
    const input = {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "direct",
      maxPlans: 1,
      now: ctx.clock.now(),
    };
    createCampaign(ctx.db, input);
    let error: unknown = null;
    try {
      createCampaign(ctx.db, { ...input, goal: "direct again" });
    } catch (caught) {
      error = caught;
    }
    expect(error).not.toBeNull();
    expect(String(error)).toContain("UNIQUE");
  });

  test("the guard names a campaign that was inserted around it", () => {
    const ctx = makeCtx({ attach: true });
    const direct = createCampaign(ctx.db, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "direct",
      maxPlans: 1,
      now: ctx.clock.now(),
    });
    expect(() => start(ctx, "guarded")).toThrow(direct.id);
  });

  test("a finished campaign leaves the session available to the index", () => {
    const ctx = makeCtx({ attach: true });
    const first = start(ctx, "first");
    updateCampaign(ctx.db, first.id, { status: "done" }, ctx.clock.now());
    const second = start(ctx, "second");
    expect(second.status).toBe("active");
  });
});
