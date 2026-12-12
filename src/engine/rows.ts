// Row shapes cross capability boundaries. They live at the root so a
// capability can share a row type with another without importing that
// capability's internals. The definitions stay in their owning domain.
export {
  type PlanRow,
  type PlanStatus,
  planRowSchema,
  type StepInput,
  type StepRow,
  type StepStatus,
  stepRowSchema,
} from "#src/capabilities/plans/domain/plan.ts";
export type { RunRow, RunStatus } from "#src/capabilities/runs/domain/run.ts";
export { type SessionMode, type SessionRow, sessionRowSchema } from "#src/capabilities/sessions/domain/session.ts";
export type { ApprovalRow, MemoryRow, PlanningRequestRow, TaskRow } from "#src/engine/domain.ts";
