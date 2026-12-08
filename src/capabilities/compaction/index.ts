export { type CanaryHost, checkCanaryOutcome } from "#src/capabilities/compaction/application/canary.ts";
export {
  type CompactionPolicy,
  DESIGN_SECTIONS,
  designReviewSections,
  extractFacts,
  FACTS_HEADER,
  type Projection,
  projectSession,
  projectTape,
  sanitizeText,
} from "#src/capabilities/compaction/application/compaction.ts";
export * from "#src/capabilities/compaction/application/compaction-canary.ts";
export * from "#src/capabilities/compaction/application/compaction-decision.ts";
export { EngineMaintenance, type MaintenanceHost } from "#src/capabilities/compaction/application/maintenance.ts";
export {
  checkContextPressure,
  compactSession,
  type PressureHost,
  pressureSignals,
} from "#src/capabilities/compaction/application/pressure.ts";
