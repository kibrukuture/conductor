/**
 * A browser dogfood is two different things and must not be confused. A
 * deterministic check drives fixed actions and is the only thing that can pass
 * acceptance. An exploration is bounded, sandboxed and recorded for the agent,
 * and it never decides the outcome by itself.
 */

/** One fixed action. `target` is a CSS selector. */
export type DogfoodAction =
  | { readonly kind: "goto"; readonly url: string }
  | { readonly kind: "click"; readonly target: string }
  | { readonly kind: "fill"; readonly target: string; readonly text: string }
  | { readonly kind: "expectText"; readonly text: string }
  | { readonly kind: "expectValue"; readonly target: string; readonly text: string }
  | { readonly kind: "expectVisible"; readonly target: string };

export interface ActionRecord {
  readonly index: number;
  readonly kind: DogfoodAction["kind"];
  readonly detail: string;
  readonly ok: boolean;
  readonly at: number;
}

export interface DeterministicRun {
  readonly ok: boolean;
  readonly actions: readonly ActionRecord[];
  readonly captures: readonly string[];
  readonly failure: string | null;
  readonly durationMs: number;
}

export interface ExplorationTask {
  /** What the agent is trying to learn or reach. */
  readonly prompt: string;
  /** The hard ceiling for this task, 1 to MAX_EXPLORATION_STEPS. */
  readonly maxSteps: number;
}

export interface ExplorationStep {
  readonly action: string;
  readonly detail: string;
}

export interface ExplorationRecord {
  readonly prompt: string;
  readonly steps: readonly ExplorationStep[];
  readonly truncated: boolean;
  /** The sandbox image the exploration ran inside. */
  readonly session: string;
  /** Structural: exploration can never be the only pass condition. */
  readonly canSatisfyAcceptance: false;
  readonly durationMs: number;
}

export interface DogfoodOutcome {
  readonly hasPassed: boolean;
  readonly reason: string | null;
  readonly deterministic: DeterministicRun | null;
  readonly exploration: ExplorationRecord | null;
}
