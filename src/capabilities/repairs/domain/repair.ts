import type { Database } from "bun:sqlite";
import { z } from "zod";

const REPAIR_ENTITY_LIST = ["step", "plan", "finish", "daemon"] as const;
export type RepairEntity = (typeof REPAIR_ENTITY_LIST)[number];

export type RepairAction =
  | "rebind"
  | "retry-verify"
  | "complete"
  | "unblock"
  | "retry-final"
  | "reopen"
  | "abandon"
  | "retry"
  | "adopt-merge"
  | "reload"
  | "drain";

export interface RepairHost {
  readonly db: Database;
  readonly now: number;
}

export interface RepairRequest {
  readonly entity: RepairEntity;
  readonly entityId: string;
  readonly action: RepairAction;
  readonly actor: string;
  readonly reason: string;
  readonly evidence?: Record<string, unknown>;
}

export const repairRowSchema = z.object({
  id: z.string(),
  entity_type: z.enum(REPAIR_ENTITY_LIST),
  entity_id: z.string(),
  action: z.string(),
  from_status: z.string(),
  to_status: z.string(),
  actor: z.string(),
  reason: z.string(),
  attempt: z.number(),
  evidence_json: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type RepairRow = z.infer<typeof repairRowSchema>;

export interface RepairOutcome {
  readonly status: "repaired" | "replayed";
  readonly repair: RepairRow;
}

export interface RepairRule {
  readonly from: readonly string[];
  readonly to: string;
  readonly fields?: Record<string, string | number | null>;
}
