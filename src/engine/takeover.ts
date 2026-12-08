/**
 * The takeover controller: a cheap, deterministic decision about whether to
 * wait, dispatch, steer, preempt, ask or hand over. It never calls a model, and
 * it never outranks the person in the chat.
 */

export type TakeoverAction = "wait" | "dispatch" | "steer" | "preempt" | "ask" | "handover";

export type TakeoverThread = "idle" | "busy" | "failed" | "missing";
export type TakeoverStep = "none" | "noncritical" | "critical";
export type TakeoverSeverity = "none" | "warning" | "critical";

export interface TakeoverInput {
  readonly thread: TakeoverThread;
  /** The user is typing or a user turn is streaming right now. */
  readonly userTurnActive: boolean;
  /** A user message is waiting behind ours. */
  readonly queuedUserMessage: boolean;
  readonly msSinceUserMessage: number;
  /** The user owes an answer to an approval or question. */
  readonly unansweredUserQuestion: boolean;
  readonly approvalPending: boolean;
  readonly activeStep: TakeoverStep;
  /** The active step performs an irreversible action without an approval. */
  readonly irreversibleUnapproved: boolean;
  readonly stepNearlyDone: boolean;
  readonly stepDependents: number;
  /** Another session needs the lease this step holds. */
  readonly leaseHeldByOther: boolean;
  readonly externalSeverity: TakeoverSeverity;
  readonly externalCount: number;
  readonly runAgeMs: number;
  readonly stalled: boolean;
  readonly deadlinePressure: number;
  readonly budgetPressure: number;
  readonly recentFailures: number;
  readonly queueDepth: number;
  readonly canaryOutstanding: boolean;
  /** Text from a file or tool output cannot raise authority. */
  readonly untrusted: boolean;
  /** Epoch ms before which a preemption cooldown forbids acting again. */
  readonly cooldownDeadlineMs: number;
  readonly now: number;
  readonly warmCache?: boolean;
  /** A running plan keeps the policy version it started with. */
  readonly policyVersion?: number;
}

export interface TakeoverDecision {
  readonly action: TakeoverAction;
  readonly score: number;
  readonly urgency: number;
  readonly interruptionCost: number;
  readonly reason: string;
  readonly policyVersion: number;
  readonly cooldownDeadlineMs: number;
}

export const TAKEOVER_POLICY_VERSION = 1;
export const ACT_THRESHOLD = 50;
export const PREEMPT_THRESHOLD = 75;
export const PREEMPT_COOLDOWN_MS = 120_000;
/** A user interaction this recent is still in progress. */
export const USER_FLOOR_MS = 3_000;

const SEVERITY_SCORE: Record<TakeoverSeverity, number> = { none: 0, warning: 20, critical: 60 };

function clamp(fraction: number): number {
  if (Number.isNaN(fraction)) return 0;
  return Math.min(1, Math.max(0, fraction));
}

function decide(
  action: TakeoverAction,
  reason: string,
  score: number,
  urgency: number,
  cost: number,
  policyVersion: number,
  cooldownDeadlineMs: number,
): TakeoverDecision {
  return { action, reason, score, urgency, interruptionCost: cost, policyVersion, cooldownDeadlineMs };
}

/**
 * Urgency argues to act; interruption cost argues to wait. The threshold and
 * the cooldown are what stop a busy thread from being shaken every tick.
 */
export function scoreTakeover(input: TakeoverInput): { urgency: number; interruptionCost: number; score: number } {
  let urgency =
    SEVERITY_SCORE[input.externalSeverity] +
    Math.min(input.externalCount, 3) * 5 +
    Math.min(input.stepDependents, 5) * 10 +
    Math.round(clamp(input.deadlinePressure) * 30) +
    Math.min(input.recentFailures, 5) * 4 +
    (input.stalled ? 25 : Math.min(Math.floor(input.runAgeMs / 60_000), 20));
  if (input.leaseHeldByOther) urgency += 55;

  const cost =
    Math.max(0, 30 - Math.floor(Math.max(0, input.msSinceUserMessage) / 1000)) +
    (input.unansweredUserQuestion ? 100 : 0) +
    (input.stepNearlyDone ? 40 : 0) +
    (input.warmCache ? 15 : 0) +
    Math.min(input.queueDepth, 5) * 5 +
    Math.round(clamp(input.budgetPressure) * 20);
  // A claim from untrusted text can lower authority, never raise it.
  if (input.untrusted) urgency = Math.min(urgency, ACT_THRESHOLD - 1);

  const score = urgency - cost;
  return { urgency, interruptionCost: cost, score };
}

export function decideTakeover(input: TakeoverInput): TakeoverDecision {
  const version = input.policyVersion ?? TAKEOVER_POLICY_VERSION;
  const { urgency, interruptionCost: cost, score } = scoreTakeover(input);

  // Ladder 1 and 2: the person always wins. No score can override this.
  if (input.userTurnActive || input.queuedUserMessage || input.msSinceUserMessage < USER_FLOOR_MS) {
    return decide("wait", "user_turn", score, urgency, cost, version, input.cooldownDeadlineMs);
  }
  if (input.unansweredUserQuestion || input.approvalPending) {
    return decide("wait", "user_answer", score, urgency, cost, version, input.cooldownDeadlineMs);
  }
  if (input.thread === "failed" || input.thread === "missing") {
    return decide("handover", `thread_${input.thread}`, score, urgency, cost, version, input.cooldownDeadlineMs);
  }
  if (input.now < input.cooldownDeadlineMs) {
    return decide("wait", "cooldown", score, urgency, cost, version, input.cooldownDeadlineMs);
  }
  if (input.irreversibleUnapproved) {
    return decide(
      "ask",
      "irreversible_action_without_approval",
      score,
      urgency,
      cost,
      version,
      input.cooldownDeadlineMs,
    );
  }

  // Ladder 3: a production error or security event outranks our own step.
  if (input.externalSeverity === "critical" && input.thread === "busy" && input.activeStep !== "critical") {
    if (score >= PREEMPT_THRESHOLD) {
      return decide(
        "preempt",
        "critical_external_event",
        score,
        urgency,
        cost,
        version,
        input.now + PREEMPT_COOLDOWN_MS,
      );
    }
    return decide(
      "wait",
      "critical_event_not_worth_interrupting",
      score,
      urgency,
      cost,
      version,
      input.cooldownDeadlineMs,
    );
  }

  // Ladder 4 to 6: our own work.
  if (input.thread === "idle") {
    if (input.canaryOutstanding) {
      return decide("steer", "verify_canary_after_handover", score, urgency, cost, version, input.cooldownDeadlineMs);
    }
    if (input.activeStep === "none") {
      return decide("dispatch", "planning_or_maintenance", score, urgency, cost, version, input.cooldownDeadlineMs);
    }
    return decide("dispatch", "idle_with_ready_step", score, urgency, cost, version, input.cooldownDeadlineMs);
  }

  if (input.stalled && score >= ACT_THRESHOLD) {
    return decide("steer", "own_step_stalled", score, urgency, cost, version, input.cooldownDeadlineMs);
  }
  const blockedWork = input.leaseHeldByOther || input.activeStep === "critical" || input.stepDependents > 0;
  if (blockedWork && score >= PREEMPT_THRESHOLD) {
    return decide("preempt", "urgent_own_work", score, urgency, cost, version, input.now + PREEMPT_COOLDOWN_MS);
  }
  return decide("wait", "own_step_running", score, urgency, cost, version, input.cooldownDeadlineMs);
}
