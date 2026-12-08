import type { ExplorationRecord, ExplorationStep, ExplorationTask } from "#src/capabilities/browser/domain/dogfood.ts";
import type { ComputerSession } from "#src/capabilities/computer/index.ts";
import { ConductorError } from "#src/shared/core.ts";

/**
 * Bounded exploration. The adapter owns the real Stagehand or Browser Use
 * interaction; it can only run against a Cua sandbox session, and the engine
 * caps the number of steps. Exploration is evidence for the agent, never the
 * verdict: the record is structurally unable to satisfy acceptance.
 */

/** The hard ceiling, whatever the task asks for. */
export const MAX_EXPLORATION_STEPS = 12;

export interface ExplorationAdapter {
  readonly name: string;
  run(
    task: ExplorationTask,
    session: ComputerSession,
  ): readonly ExplorationStep[] | Promise<readonly ExplorationStep[]>;
}

export interface ExplorationOptions {
  readonly session: ComputerSession;
  readonly adapter: ExplorationAdapter;
  readonly task: ExplorationTask;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runExplorationTask(options: ExplorationOptions): Promise<ExplorationRecord> {
  const { maxSteps } = options.task;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_EXPLORATION_STEPS) {
    throw new ConductorError("invalid_input", `maxSteps must be an integer from 1 to ${MAX_EXPLORATION_STEPS}`);
  }
  if (options.task.prompt.trim().length === 0) {
    throw new ConductorError("invalid_input", "an exploration task needs a prompt");
  }
  const started = Date.now();
  let steps: readonly ExplorationStep[];
  try {
    steps = await options.adapter.run(options.task, options.session);
  } catch (error) {
    throw new ConductorError("internal", `exploration adapter ${options.adapter.name} failed: ${messageOf(error)}`);
  }
  return {
    prompt: options.task.prompt,
    steps: steps.slice(0, maxSteps),
    truncated: steps.length > maxSteps,
    session: options.session.image,
    canSatisfyAcceptance: false,
    durationMs: Date.now() - started,
  };
}
