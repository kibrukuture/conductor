export {
  type BrowserActionPage,
  type BrowserPort,
  type BrowserSessionPort,
  type DeterministicOptions,
  runDeterministicDogfood,
} from "#src/capabilities/browser/application/deterministic.ts";
export {
  type ExplorationAdapter,
  type ExplorationOptions,
  MAX_EXPLORATION_STEPS,
  runExplorationTask,
} from "#src/capabilities/browser/application/explore.ts";
export { judgeDogfoodOutcome } from "#src/capabilities/browser/application/judge.ts";
export type {
  ActionRecord,
  DeterministicRun,
  DogfoodAction,
  DogfoodOutcome,
  ExplorationRecord,
  ExplorationStep,
  ExplorationTask,
} from "#src/capabilities/browser/domain/dogfood.ts";
