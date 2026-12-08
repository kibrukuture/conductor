import type { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ComputerSession } from "#src/capabilities/computer/application/session.ts";
import { audit, blockStep } from "#src/engine/domain.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { ConductorError } from "#src/shared/core.ts";

/**
 * The bounded dogfood loop: launch, observe, assert, capture the failure and
 * hand it to a repair, rerun. The agent decides what to fix; the loop decides
 * whether the engine's criteria passed. Exhaustion is a block with evidence,
 * never a pass.
 */

export interface FeedbackLoopOptions {
  readonly session: ComputerSession;
  readonly outputDir: string;
  /** Hard cap on observe/assert/repair rounds. Default 3. */
  readonly maxAttempts?: number;
  readonly launch: () => Promise<void> | void;
  readonly observe: () => Promise<string> | string;
  readonly assert: (observation: string) => Promise<void> | void;
  readonly repair: (failure: string) => Promise<void> | void;
}

export interface FeedbackEvidence {
  readonly before: string;
  readonly after: string;
}

export interface FeedbackAttempt {
  readonly number: number;
  readonly passed: boolean;
  readonly observation: string;
  readonly failure: string | null;
  readonly evidence: FeedbackEvidence | null;
}

export interface FeedbackOutcome {
  readonly passed: boolean;
  readonly exhausted: boolean;
  readonly iterations: number;
  readonly attempts: readonly FeedbackAttempt[];
  readonly actions: readonly string[];
  readonly evidence: FeedbackEvidence | null;
  /** Written on exhaustion, for the repair step. */
  readonly bundlePath: string | null;
  readonly repairPrompt: string | null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function feedbackRepairPrompt(outcome: FeedbackOutcome): string {
  const last = outcome.attempts[outcome.attempts.length - 1];
  return [
    `The computer check failed after ${outcome.iterations} iteration(s).`,
    last ? `Observation: ${last.observation}` : "",
    last?.failure ? `Failure: ${last.failure}` : "",
    last?.evidence ? `Frames: ${last.evidence.before} -> ${last.evidence.after}` : "",
    "Fix the cause in the built surface, then rerun the same check.",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

export async function runFeedbackLoop(options: FeedbackLoopOptions): Promise<FeedbackOutcome> {
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new ConductorError("invalid_input", "maxAttempts must be a positive integer");
  }
  const outputDir = resolve(options.outputDir);
  mkdirSync(outputDir, { recursive: true });
  const actions: string[] = [];
  const record = (action: string, detail: string) => actions.push(`${new Date().toISOString()} ${action}: ${detail}`);
  const attempts: FeedbackAttempt[] = [];

  record("launch", "starting the surface");
  await options.launch();
  record("launch", "ready");

  let lastEvidence: FeedbackEvidence | null = null;
  for (let number = 1; number <= maxAttempts; number += 1) {
    const reading = await options.observe();
    record("observe", reading);
    try {
      await options.assert(reading);
      record("assert", "passed");
      attempts.push({ number, passed: true, observation: reading, failure: null, evidence: null });
      return {
        passed: true,
        exhausted: false,
        iterations: number,
        attempts,
        actions,
        evidence: lastEvidence,
        bundlePath: null,
        repairPrompt: null,
      };
    } catch (error) {
      const failure = messageOf(error);
      record("assert", `failed: ${failure}`);
      const before = await options.session.screenshot(`feedback-${number}-before`);
      if (number === maxAttempts) {
        const after = await options.session.screenshot(`feedback-${number}-after`);
        lastEvidence = { before: before.path, after: after.path };
        attempts.push({ number, passed: false, observation: reading, failure, evidence: lastEvidence });
        break;
      }
      record("repair", `handing over: ${failure}`);
      await options.repair(failure);
      const after = await options.session.screenshot(`feedback-${number}-after`);
      lastEvidence = { before: before.path, after: after.path };
      attempts.push({ number, passed: false, observation: reading, failure, evidence: lastEvidence });
    }
  }

  const outcome: FeedbackOutcome = {
    passed: false,
    exhausted: true,
    iterations: attempts.length,
    attempts,
    actions,
    evidence: lastEvidence,
    bundlePath: join(outputDir, "feedback.json"),
    repairPrompt: null,
  };
  const prompt = feedbackRepairPrompt(outcome);
  writeFileSync(join(outputDir, "feedback.json"), `${JSON.stringify({ ...outcome, repairPrompt: prompt }, null, 2)}\n`);
  writeFileSync(join(outputDir, "repair-prompt.md"), `${prompt}\n`);
  return { ...outcome, repairPrompt: prompt };
}

/** Exhaustion blocks the step and records the frames, log and prompt. */
export function blockOnExhaustion(
  host: { readonly db: Database; readonly now: number },
  stepId: string,
  outcome: FeedbackOutcome,
): StepRow {
  if (!outcome.exhausted) throw new ConductorError("invalid_input", "the feedback loop did not exhaust");
  const last = outcome.attempts[outcome.attempts.length - 1];
  const step = blockStep(
    host.db,
    stepId,
    host.now,
    `computer feedback exhausted after ${outcome.iterations} iteration(s): ${last?.failure ?? "no failure recorded"}`,
  );
  audit(host.db, host.now, "system", "step.feedback_exhausted", "step", stepId, undefined, {
    iterations: outcome.iterations,
    bundlePath: outcome.bundlePath,
    repairPrompt: outcome.repairPrompt,
    evidence: last?.evidence ?? null,
    actions: outcome.actions,
  });
  return step;
}
