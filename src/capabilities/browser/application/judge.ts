import type { DeterministicRun, DogfoodOutcome, ExplorationRecord } from "#src/capabilities/browser/domain/dogfood.ts";

/**
 * The verdict has one owner. Only a deterministic run can pass; exploration
 * contributes evidence and can never be the only proof, even when it says the
 * page looked fine.
 */
export function judgeDogfoodOutcome(input: {
  readonly deterministic: DeterministicRun | null;
  readonly exploration: ExplorationRecord | null;
}): DogfoodOutcome {
  if (input.deterministic?.ok === true) {
    return { hasPassed: true, reason: null, deterministic: input.deterministic, exploration: input.exploration };
  }
  const reason =
    input.deterministic === null
      ? input.exploration === null
        ? "no dogfood ran"
        : "an exploration cannot satisfy acceptance; run a deterministic check"
      : `deterministic dogfood failed: ${input.deterministic.failure ?? "unknown failure"}`;
  return { hasPassed: false, reason, deterministic: input.deterministic, exploration: input.exploration };
}
