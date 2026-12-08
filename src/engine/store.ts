// Cross-capability data access. A capability's public entry re-exports its
// own rows and repositories, but two capabilities that depend on each other
// cannot both import each other's entry without a cycle. They meet here
// instead, which is the same data with no capability orchestration.

export {
  activeCampaignForSession,
  createCampaign,
  getCampaign,
  listCampaigns,
  updateCampaign,
} from "#src/capabilities/campaigns/adapters/campaign-repository.ts";
export type { CampaignRow, CampaignStatus } from "#src/capabilities/campaigns/domain/campaign.ts";
export {
  countStepsByStatus,
  getPlan,
  getPlanSteps,
  getStep,
  getStepByKey,
  listPlans,
} from "#src/capabilities/plans/adapters/plan-repository.ts";
export { validatePlanSteps } from "#src/capabilities/plans/application/validate-plan.ts";
export type { PlanRow, PlanStatus, StepInput, StepRow, StepStatus } from "#src/capabilities/plans/domain/plan.ts";
export type { RunRow, RunStatus } from "#src/capabilities/runs/domain/run.ts";
export {
  getSession,
  listSessions,
  markSessionAttached,
  markSessionDetached,
  setSessionMode,
  upsertSession,
} from "#src/capabilities/sessions/adapters/session-repository.ts";
export type {
  ClassificationDecision,
  SessionMode,
  SessionRow,
} from "#src/capabilities/sessions/domain/session.ts";
