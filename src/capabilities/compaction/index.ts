export { type CanaryHost, checkCanaryOutcome } from "./application/canary";
export {
  buildCanary,
  buildCheckpoint,
  type CanaryExpected,
  type Checkpoint,
  type CompactionDecision,
  type CompactionPolicy,
  type CompactionPolicyFull,
  checkCanary,
  DESIGN_SECTIONS,
  decideCompaction,
  designReviewSections,
  expectedCanary,
  extractFacts,
  FACTS_HEADER,
  type PressureSignals,
  type Projection,
  projectItems,
  projectSession,
  renderCheckpoint,
  sanitizeText,
} from "./application/compaction";
export { EngineMaintenance, type MaintenanceHost } from "./application/maintenance";
export {
  checkContextPressure,
  compactSession,
  type PressureHost,
  pressureSignals,
} from "./application/pressure";
