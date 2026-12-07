// Cross-capability data access. A capability's public entry re-exports its
// own rows and repositories, but two capabilities that depend on each other
// cannot both import each other's entry without a cycle. They meet here
// instead, which is the same data with no capability orchestration.

export {
  createCampaign,
  getCampaign,
  listCampaigns,
  updateCampaign,
} from "../capabilities/campaigns/adapters/campaign-repository";
export type { CampaignRow, CampaignStatus } from "../capabilities/campaigns/domain/campaign";
export {
  countStepsByStatus,
  getPlan,
  getPlanSteps,
  getStep,
  getStepByKey,
  listPlans,
} from "../capabilities/plans/adapters/plan-repository";
export { validatePlanSteps } from "../capabilities/plans/application/validate-plan";
export type { PlanRow, PlanStatus, StepInput, StepRow, StepStatus } from "../capabilities/plans/domain/plan";
export type { RunRow, RunStatus } from "../capabilities/runs/domain/run";
export {
  getSession,
  listSessions,
  markSessionAttached,
  markSessionDetached,
  setSessionMode,
  upsertSession,
} from "../capabilities/sessions/adapters/session-repository";
export type {
  ClassificationDecision,
  SessionMode,
  SessionRow,
} from "../capabilities/sessions/domain/session";
