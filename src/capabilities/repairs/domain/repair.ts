import type { Database } from "bun:sqlite";

export type RepairEntity = "step" | "plan" | "finish" | "daemon";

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

export interface RepairRow {
  readonly id: string;
  readonly entity_type: RepairEntity;
  readonly entity_id: string;
  readonly action: string;
  readonly from_status: string;
  readonly to_status: string;
  readonly actor: string;
  readonly reason: string;
  readonly attempt: number;
  readonly evidence_json: string;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface RepairOutcome {
  readonly status: "repaired" | "replayed";
  readonly repair: RepairRow;
}

export interface RepairRule {
  readonly from: readonly string[];
  readonly to: string;
  readonly fields?: Record<string, string | number | null>;
}
