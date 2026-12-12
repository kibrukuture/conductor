import { z } from "zod";
import {
  cancelPlan,
  cleanupBranch,
  getPlan,
  pausePlan,
  resumePlan,
  setPlanPriority,
} from "#src/capabilities/plans/index.ts";
import { deleteRunWorktree } from "#src/capabilities/runs/index.ts";
import { audit } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import { ConductorError, messageOf, mustExist } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema, idRowSchema } from "#src/shared/schema.ts";

export type BoardAction = "pause" | "resume" | "retire" | "priority";

export interface BoardActionInput {
  readonly conductor: Conductor;
  readonly planId: string;
  readonly action: BoardAction;
  readonly body: Record<string, unknown>;
}

const liveRunSchema = z.object({ id: z.string() });

type LiveRun = z.infer<typeof liveRunSchema>;

function text(input: unknown): string {
  return typeof input === "string" ? input : "";
}

function liveRuns(conductor: Conductor, planId: string): LiveRun[] {
  return checkedRows(
    liveRunSchema,
    conductor.db
      .query(
        `SELECT r.id FROM runs r JOIN steps s ON s.id = r.step_id
         WHERE s.plan_id = ? AND r.status IN ('queued','running','uncertain')`,
      )
      .all(planId),
  );
}

/** Cancels and cleans up. History stays; an unmerged branch is explicitly kept. */
function retirePlan(conductor: Conductor, planId: string, confirmTitle: string): unknown {
  const plan = mustExist(getPlan(conductor.db, planId), "plan");
  if (confirmTitle.trim() !== plan.title) {
    throw new ConductorError("invalid_input", "the typed title does not match the plan title");
  }
  if (plan.status === "done" || plan.status === "cancelled") {
    throw new ConductorError("conflict", `plan ${planId} is already ${plan.status}`);
  }
  if (liveRuns(conductor, planId).length > 0) {
    throw new ConductorError("conflict", "a run is still live; pause and wait for it to stop before deleting");
  }
  cancelPlan(conductor, planId, "retired from the board");
  let worktrees = 0;
  const runs = checkedRows(
    idRowSchema,
    conductor.db.query("SELECT id FROM runs WHERE step_id IN (SELECT id FROM steps WHERE plan_id = ?)").all(planId),
  );
  for (const run of runs) {
    try {
      if (
        deleteRunWorktree(conductor.db, {
          root: conductor.workspaceRoot,
          runId: run.id,
          now: conductor.now(),
          force: true,
        })
      ) {
        worktrees++;
      }
    } catch (error) {
      conductor.logger.warn("a worktree could not be removed yet", { runId: run.id, error: messageOf(error) });
    }
  }
  const branch = plan.branch
    ? cleanupBranch({
        db: conductor.db,
        root: conductor.workspaceRoot,
        branch: plan.branch,
        planId,
        actor: "board",
        now: conductor.now(),
      })
    : null;
  return { status: "cancelled", worktrees, branch };
}

/** Renumbers the queue after moving one draft. Lower number runs first. */
function moveDraft(conductor: Conductor, planId: string, direction: string): unknown {
  const plan = mustExist(getPlan(conductor.db, planId), "plan");
  if (plan.status !== "draft") throw new ConductorError("conflict", "only a draft can move in the queue");
  return tx(conductor.db, () => {
    const rows = checkedRows(
      idRowSchema,
      conductor.db
        .query(
          `SELECT p.id FROM plans p JOIN sessions s ON s.id = p.session_id
           WHERE p.status = 'draft' AND s.workspace_id = (
             SELECT workspace_id FROM sessions WHERE id = ?
           )
           ORDER BY p.priority ASC, p.created_at ASC, p.id ASC`,
        )
        .all(plan.session_id),
    );
    const index = rows.findIndex((row) => row.id === planId);
    if (index < 0) throw new ConductorError("not_found", `draft ${planId} is not in the queue`);
    const target = direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= rows.length) return { moved: false, reason: "already at the end of the queue" };
    const next = [...rows];
    const [moved] = next.splice(index, 1);
    if (!moved) return { moved: false, reason: "draft disappeared" };
    next.splice(target, 0, moved);
    for (const [position, row] of next.entries()) {
      conductor.db
        .query("UPDATE plans SET priority = ?, updated_at = ? WHERE id = ? AND status = 'draft'")
        .run((position + 1) * 10, conductor.now(), row.id);
    }
    setPlanPriority(conductor, planId, (target + 1) * 10, "moved from the board queue");
    return { moved: true, position: target + 1 };
  });
}

/**
 * Hard delete: remove the plan row and its dependent rows after the title is
 * confirmed and no run is live. Worktrees and a merged branch are cleaned
 * first; an unmerged branch is kept and reported, never silently deleted.
 */
export function deletePlanHard(conductor: Conductor, planId: string, confirmTitle: string): unknown {
  const plan = mustExist(getPlan(conductor.db, planId), "plan");
  if (confirmTitle.trim() !== plan.title) {
    throw new ConductorError("invalid_input", "the typed title does not match the plan title");
  }
  if (liveRuns(conductor, planId).length > 0) {
    throw new ConductorError("conflict", "a run is still live; pause and wait for it to stop before deleting");
  }
  let worktrees = 0;
  const runs = checkedRows(
    idRowSchema,
    conductor.db.query("SELECT id FROM runs WHERE step_id IN (SELECT id FROM steps WHERE plan_id = ?)").all(planId),
  );
  for (const run of runs) {
    try {
      if (
        deleteRunWorktree(conductor.db, {
          root: conductor.workspaceRoot,
          runId: run.id,
          now: conductor.now(),
          force: true,
          isDiscarded: true,
        })
      ) {
        worktrees++;
      }
    } catch (error) {
      conductor.logger.warn("a worktree could not be removed yet", { runId: run.id, error: messageOf(error) });
    }
  }
  const branch = plan.branch
    ? cleanupBranch({
        db: conductor.db,
        root: conductor.workspaceRoot,
        branch: plan.branch,
        planId,
        actor: "board",
        now: conductor.now(),
      })
    : null;
  conductor.db.query("DELETE FROM plans WHERE id = ?").run(planId);
  audit(conductor.db, conductor.now(), "owner", "plan.deleted", "plan", planId, undefined, {
    title: plan.title,
    worktrees,
    branch,
  });
  return { deleted: true, worktrees, branch };
}

export function runBoardAction(input: BoardActionInput): unknown {
  const { conductor, planId, action, body } = input;
  if (action === "pause") {
    const plan = mustExist(getPlan(conductor.db, planId), "plan");
    if (plan.status !== "active") throw new ConductorError("conflict", `plan ${planId} is ${plan.status}`);
    return pausePlan(conductor, planId);
  }
  if (action === "resume") {
    const plan = mustExist(getPlan(conductor.db, planId), "plan");
    if (plan.status !== "paused") throw new ConductorError("conflict", `plan ${planId} is ${plan.status}`);
    return resumePlan(conductor, planId);
  }
  if (action === "retire") return retirePlan(conductor, planId, text(body["confirmTitle"]));
  if (action === "priority") {
    const direction = text(body["direction"]);
    if (direction !== "up" && direction !== "down") {
      throw new ConductorError("invalid_input", "priority needs direction up or down");
    }
    return moveDraft(conductor, planId, direction);
  }
  throw new ConductorError("invalid_input", `unknown board action ${String(action)}`);
}

/** The number of drafts, used by the board header. */
export function draftCount(conductor: Conductor, workspaceId: string): number {
  return (
    checkedRow(
      countRowSchema,
      conductor.db
        .query(
          `SELECT COUNT(*) AS n FROM plans p JOIN sessions s ON s.id = p.session_id
           WHERE p.status = 'draft' AND s.workspace_id = ?`,
        )
        .get(workspaceId),
    )?.n ?? 0
  );
}
