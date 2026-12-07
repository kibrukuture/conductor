export { type CanaryHost, checkCanaryOutcome } from "#src/capabilities/compaction/application/canary.ts";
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
  projectSession,
  projectTape,
  renderCheckpoint,
  sanitizeText,
} from "#src/capabilities/compaction/application/compaction.ts";
export { EngineMaintenance, type MaintenanceHost } from "#src/capabilities/compaction/application/maintenance.ts";
export {
  checkContextPressure,
  compactSession,
  type PressureHost,
  pressureSignals,
} from "#src/capabilities/compaction/application/pressure.ts";
