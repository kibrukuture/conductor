export type CampaignStatus = "active" | "paused" | "done" | "cancelled" | "exhausted";

export interface CampaignRow {
  id: string;
  workspace_id: string;
  session_id: string;
  goal: string;
  status: CampaignStatus;
  max_plans: number;
  plan_count: number;
  started_at: number;
  deadline_at: number | null;
  last_plan_id: string | null;
  stop_reason: string | null;
  created_at: number;
  updated_at: number;
}
