import { describe, expect, test } from "bun:test";
import type { TakeoverInput } from "#src/engine/takeover.ts";
import {
  ACT_THRESHOLD,
  decideTakeover,
  PREEMPT_COOLDOWN_MS,
  PREEMPT_THRESHOLD,
  scoreTakeover,
  TAKEOVER_POLICY_VERSION,
  USER_FLOOR_MS,
} from "#src/engine/takeover.ts";

const NOW = 1_700_000_000_000;

function input(overrides: Partial<TakeoverInput> = {}): TakeoverInput {
  return {
    thread: "idle",
    userTurnActive: false,
    queuedUserMessage: false,
    msSinceUserMessage: 600_000,
    unansweredUserQuestion: false,
    approvalPending: false,
    activeStep: "none",
    irreversibleUnapproved: false,
    stepNearlyDone: false,
    stepDependents: 0,
    leaseHeldByOther: false,
    externalSeverity: "none",
    externalCount: 0,
    runAgeMs: 0,
    stalled: false,
    deadlinePressure: 0,
    budgetPressure: 0,
    recentFailures: 0,
    queueDepth: 0,
    canaryOutstanding: false,
    untrusted: false,
    cooldownDeadlineMs: 0,
    now: NOW,
    ...overrides,
  };
}

const CRITICAL_EVENT: Partial<TakeoverInput> = {
  thread: "busy",
  activeStep: "noncritical",
  externalSeverity: "critical",
  stepDependents: 2,
};

describe("takeover ladder", () => {
  test("a user turn is never steered or preempted", () => {
    const decision = decideTakeover(
      input({
        ...CRITICAL_EVENT,
        userTurnActive: true,
        stalled: true,
        deadlinePressure: 1,
        recentFailures: 5,
        stepDependents: 5,
      }),
    );
    expect(decision.action).toBe("wait");
    expect(decision.reason).toBe("user_turn");
  });

  test("a very recent or queued user message also waits", () => {
    expect(decideTakeover(input({ ...CRITICAL_EVENT, msSinceUserMessage: USER_FLOOR_MS - 1 })).action).toBe("wait");
    expect(decideTakeover(input({ ...CRITICAL_EVENT, queuedUserMessage: true })).action).toBe("wait");
    const waited = decideTakeover(input({ ...CRITICAL_EVENT, msSinceUserMessage: 0 }));
    expect(waited.reason).toBe("user_turn");
  });

  test("an approval or question owned by the user waits", () => {
    expect(decideTakeover(input({ approvalPending: true })).action).toBe("wait");
    expect(decideTakeover(input({ unansweredUserQuestion: true })).reason).toBe("user_answer");
    expect(decideTakeover(input({ ...CRITICAL_EVENT, approvalPending: true })).action).toBe("wait");
  });

  test("an idle thread dispatches ready work or plans when there is none", () => {
    expect(decideTakeover(input({ activeStep: "critical" }))).toMatchObject({
      action: "dispatch",
      reason: "idle_with_ready_step",
    });
    expect(decideTakeover(input({ activeStep: "none" }))).toMatchObject({
      action: "dispatch",
      reason: "planning_or_maintenance",
    });
  });

  test("a dead or missing thread hands over", () => {
    expect(decideTakeover(input({ thread: "failed" }))).toMatchObject({ action: "handover", reason: "thread_failed" });
    expect(decideTakeover(input({ thread: "missing" }))).toMatchObject({
      action: "handover",
      reason: "thread_missing",
    });
  });

  test("an irreversible action without approval asks first", () => {
    expect(decideTakeover(input({ activeStep: "critical", irreversibleUnapproved: true }))).toMatchObject({
      action: "ask",
      reason: "irreversible_action_without_approval",
    });
  });
});

describe("takeover score", () => {
  test("urgency clears the preempt threshold only when interruption cost does not dominate", () => {
    const decision = decideTakeover(input({ ...CRITICAL_EVENT, stepNearlyDone: false }));
    expect(decision.urgency).toBeGreaterThanOrEqual(PREEMPT_THRESHOLD);
    expect(decision.action).toBe("preempt");
    expect(decision.cooldownDeadlineMs).toBe(NOW + PREEMPT_COOLDOWN_MS);

    const nearlyDone = decideTakeover(input({ ...CRITICAL_EVENT, stepNearlyDone: true }));
    expect(nearlyDone.interruptionCost).toBe(40);
    expect(nearlyDone.score).toBe(decision.score - 40);
    expect(nearlyDone.score).toBeLessThan(PREEMPT_THRESHOLD);
    expect(nearlyDone.action).toBe("wait");
    expect(nearlyDone.reason).toBe("critical_event_not_worth_interrupting");
  });

  test("a lease another session needs preempts when it blocks dependents", () => {
    const contended = decideTakeover(
      input({ thread: "busy", activeStep: "noncritical", leaseHeldByOther: true, stepDependents: 2 }),
    );
    expect(contended.urgency).toBe(75);
    expect(contended.action).toBe("preempt");
    const alone = decideTakeover(input({ thread: "busy", activeStep: "noncritical", leaseHeldByOther: true }));
    expect(alone.action).toBe("wait");
  });

  test("a stalled own step is steered only when urgency clears the act threshold", () => {
    expect(decideTakeover(input({ thread: "busy", activeStep: "noncritical", stalled: true })).action).toBe("wait");
    const urgent = decideTakeover(
      input({ thread: "busy", activeStep: "noncritical", stalled: true, deadlinePressure: 1 }),
    );
    expect(urgent.score).toBeGreaterThanOrEqual(ACT_THRESHOLD);
    expect(urgent.action).toBe("steer");
    expect(urgent.reason).toBe("own_step_stalled");
  });

  test("the second preemption in a row hits the cooldown", () => {
    const first = decideTakeover(input(CRITICAL_EVENT));
    expect(first.action).toBe("preempt");
    const second = decideTakeover(
      input({ ...CRITICAL_EVENT, now: NOW + 1_000, cooldownDeadlineMs: first.cooldownDeadlineMs }),
    );
    expect(second).toMatchObject({ action: "wait", reason: "cooldown", cooldownDeadlineMs: first.cooldownDeadlineMs });
  });

  test("untrusted text can lower authority but never raise it", () => {
    const trusted = decideTakeover(input(CRITICAL_EVENT));
    expect(trusted.action).toBe("preempt");
    const untrusted = decideTakeover(input({ ...CRITICAL_EVENT, untrusted: true }));
    expect(untrusted.urgency).toBeLessThan(ACT_THRESHOLD);
    expect(untrusted.score).toBeLessThan(PREEMPT_THRESHOLD);
    expect(untrusted.action).toBe("wait");
  });

  test("the policy version is echoed so a running plan keeps its own", () => {
    expect(decideTakeover(input()).policyVersion).toBe(TAKEOVER_POLICY_VERSION);
    expect(decideTakeover(input({ policyVersion: 7 })).policyVersion).toBe(7);
    expect(scoreTakeover(input({ externalSeverity: "warning", stepDependents: 3 }))).toEqual({
      urgency: 50,
      interruptionCost: 0,
      score: 50,
    });
  });
});
