import type { Database } from "bun:sqlite";
import type { VerificationResult } from "#src/agent/verify.ts";
import { type FailureFrameResult, type FrameSource, runWithFailureFrames } from "#src/capabilities/visual/index.ts";
import { audit } from "#src/engine/domain.ts";
import type { Logger } from "#src/shared/logging.ts";

/**
 * Runs a step's checks inside a before/after render. A renderer failure loses
 * evidence, never the step: the checks are re-run and the caller keeps the
 * artifact/manual proof as the fallback.
 */
export async function verifyWithFrames(options: {
  db: Database;
  now: number;
  stepId: string;
  stepKey: string;
  outputDir: string;
  render: () => Promise<FrameSource> | FrameSource;
  check: () => Promise<VerificationResult>;
  logger: Logger;
}): Promise<{ acceptance: VerificationResult; frames: FailureFrameResult | null }> {
  let verification: VerificationResult | null = null;
  const frames = await runWithFailureFrames({
    outputDir: options.outputDir,
    name: options.stepKey,
    render: options.render,
    run: async () => {
      verification = await options.check();
      if (!verification.hasPassed) throw new Error(verification.failureSummary);
    },
  }).catch((error: unknown) => {
    options.logger.warn("failure frames could not be captured", {
      stepId: options.stepId,
      error: String(error),
    });
    return null;
  });
  const acceptance = verification ?? (await options.check());
  if (frames?.after) {
    audit(options.db, options.now, "system", "step.failure_frames", "step", options.stepId, undefined, {
      before: frames.before.path,
      after: frames.after.path,
    });
  }
  return { acceptance, frames };
}
