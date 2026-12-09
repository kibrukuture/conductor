import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { errorOf, makeCtx } from "#test/helpers.ts";

const STEP = {
  key: "s1",
  title: "one",
  description: "one",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function ctx() {
  return makeCtx({
    attach: true,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true, repoGateCommand: "true" },
    },
  });
}

function createPlan(target: ReturnType<typeof ctx>, sessionId = target.sessionId, title = "plan") {
  return target.conductor.createPlan({
    sessionId,
    title,
    goal: "goal",
    steps: [STEP],
  });
}

function otherSession(target: ReturnType<typeof ctx>) {
  const root = mkdtempSync(join(tmpdir(), "conductor-one-active-"));
  const workspace = mustExist(target.conductor.registerWorkspace({ name: "other", rootPath: root }), "workspace");
  const runtimeId = "rt-other";
  target.runtime.addSession(runtimeId, workspace.id);
  const session = target.conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: runtimeId });
  target.conductor.attachSession(session.id, "tester");
  return session;
}

describe("one active plan per workspace", () => {
  test("a second draft in the same workspace is refused with the owner id", () => {
    const target = ctx();
    const owner = createPlan(target, target.sessionId, "owner");
    const second = createPlan(target, target.sessionId, "second");
    expect(target.conductor.submitPlan(owner.id).plan.status).toBe("active");

    let caught: unknown;
    try {
      target.conductor.submitPlan(second.id);
    } catch (error) {
      caught = error;
    }
    const failure = errorOf(caught);
    expect(failure.code).toBe("policy_denied");
    expect(failure.details).toMatchObject({ ownerPlanId: owner.id });
    expect(getPlan(target.db, second.id)?.status).toBe("draft");
  });

  test("a draft in another workspace is allowed", () => {
    const target = ctx();
    const owner = createPlan(target, target.sessionId, "owner");
    expect(target.conductor.submitPlan(owner.id).plan.status).toBe("active");

    const other = otherSession(target);
    const draft = createPlan(target, other.id, "other");
    expect(target.conductor.submitPlan(draft.id).plan.status).toBe("active");
  });

  test("after the owner is done and merged the draft submits", () => {
    const target = ctx();
    const owner = createPlan(target, target.sessionId, "owner");
    const second = createPlan(target, target.sessionId, "second");
    expect(target.conductor.submitPlan(owner.id).plan.status).toBe("active");

    target.db.query("UPDATE plans SET status = 'done' WHERE id = ?").run(owner.id);
    appendTruthEvent(target.db, {
      stepId: null,
      runId: null,
      event: "plan.merged",
      commitSha: "merge-sha",
      payload: { planId: owner.id, mergeCommit: "merge-sha" },
      now: target.clock.now(),
    });

    expect(target.conductor.submitPlan(second.id).plan.status).toBe("active");
  });

  test("resuming a paused plan is refused while another plan is active", () => {
    const target = ctx();
    const paused = createPlan(target, target.sessionId, "paused");
    const owner = createPlan(target, target.sessionId, "owner");
    expect(target.conductor.submitPlan(paused.id).plan.status).toBe("active");
    expect(target.conductor.pausePlan(paused.id).status).toBe("paused");
    expect(target.conductor.submitPlan(owner.id).plan.status).toBe("active");

    let caught: unknown;
    try {
      target.conductor.resumePlan(paused.id);
    } catch (error) {
      caught = error;
    }
    const failure = errorOf(caught);
    expect(failure.code).toBe("policy_denied");
    expect(failure.details).toMatchObject({ ownerPlanId: owner.id });
    expect(getPlan(target.db, paused.id)?.status).toBe("paused");
  });
});
