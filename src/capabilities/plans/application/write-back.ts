import type { Database } from "bun:sqlite";
import { z } from "zod";
import { enqueueOutbox, getTask } from "#src/engine/domain.ts";
import { getPlan, getPlanSteps } from "#src/engine/store.ts";
import type { Integration } from "#src/runtime/integrations.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { rows as rowsOf } from "#src/shared/core.ts";
import { checkedRows } from "#src/shared/schema.ts";

const enqueueWriteBacksRowSchema = z.object({ plan_id: z.string(), task_id: z.string() });

/** Where a finished plan reports back. */
export interface WriteBackHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly integrations: Integration[];
  readonly now: number;
}

export function enqueueWriteBacks(host: WriteBackHost, now = host.now): number {
  const rows = checkedRows(
    enqueueWriteBacksRowSchema,
    host.db
      .query(
        `SELECT p.id AS plan_id, t.id AS task_id FROM plans p
       JOIN tasks t ON t.plan_id = p.id
       WHERE p.status IN ('done','blocked')`,
      )
      .all(),
  );
  let queued = 0;
  for (const row of rows) {
    const inserted = enqueueOutbox(host.db, {
      topic: "integration.write_back",
      payload: { planId: row.plan_id, taskId: row.task_id },
      dedupeKey: `writeback:${row.plan_id}`,
      now,
    });
    if (inserted) queued++;
  }
  return queued;
}

export async function deliverWriteBack(host: WriteBackHost, planId: string, taskId: string): Promise<void> {
  const plan = getPlan(host.db, planId);
  const task = getTask(host.db, taskId);
  if (!plan || !task) return;
  if (!host.config.integrations[task.source]?.writeBack) return;
  const integration = host.integrations.find((i) => i.id === task.source);
  if (!integration?.report) return;
  const steps = getPlanSteps(host.db, plan.id);
  const done = steps.filter((s) => s.status === "done").length;
  const blocked = steps.filter((s) => s.status === "blocked").map((s) => s.key);
  await integration.report({
    title: `Conductor: ${plan.title} is ${plan.status}`,
    body: `${done}/${steps.length} steps done${blocked.length ? `, blocked: ${blocked.join(", ")}` : ""}.`,
    url: task.url ?? undefined,
    sourceId: task.source_id,
    idempotencyKey: `writeback:${plan.id}`,
  });
}
