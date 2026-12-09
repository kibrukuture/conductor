import type { Database } from "bun:sqlite";
import type { createApproval } from "#src/capabilities/approvals/index.ts";
import type { ApprovalRow } from "#src/engine/rows.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import type { Logger } from "#src/shared/logging.ts";

export const APPROACH_STEP_KEY = "__approach";
export const APPROACH_FILE = ".conductor/approach.md";

export type ApprovalInput = Parameters<typeof createApproval>[1];

export interface PlanLifecycleHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly logger: Logger;
  readonly ownerId?: string;
  readonly workspaceRoot?: string;
  isKilled?(): boolean;
  requestApproval(input: ApprovalInput): ApprovalRow;
  attachSession(sessionId: string, actor: string): void;
}
