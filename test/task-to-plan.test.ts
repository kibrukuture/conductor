import { beforeEach, describe, expect, test } from "bun:test";
import { listPlans } from "#src/capabilities/plans/index.ts";
import { getTask, upsertTask } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, mustExist as mustExistRow, row as rowOf } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

const PROPOSAL = {
  title: "fix the crash",
  goal: "stop the crash",
  steps: [
    {
      key: "fix",
      title: "fix it",
      description: "remove the null deref",
      acceptance: [{ kind: "command", command: "bun test" }],
    },
  ],
};
const fenced = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

function conductorWith(ctx: TestCtx, autoPlanFromTasks: boolean): Conductor {
  return new Conductor({
    db: ctx.db,
    clock: ctx.clock,
    runtime: ctx.runtime,
    ownerId: "daemon-a",
    workspaceRoot: ctx.root,
    config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, autoPlanFromTasks } },
  });
}

function addTask(ctx: TestCtx) {
  return upsertTask(ctx.db, {
    source: "linear",
    sourceId: "ABC-1",
    title: "ABC-1: crash on empty input",
    body: "TypeError at src/a.ts:10",
    url: "https://linear/ABC-1",
    dedupeKey: "linear:issue:ABC-1:t1",
    now: ctx.clock.now(),
  }).task;
}

describe("task to plan", () => {
  let ctx: TestCtx;
  beforeEach(() => {
    ctx = makeCtx({ attach: true });
  });

  test("a new task becomes a planning request and then a planned task", async () => {
    const conductor = conductorWith(ctx, true);
    const task = addTask(ctx);
    ctx.runtime.scriptSession("rt-1", [{ outcome: "ok", payload: { summary: fenced(PROPOSAL) } }]);

    await conductor.tick(); // creates the request and sends the planning prompt
    const request = mustExistRow(
      rowOf<{
        id: string;
        status: string;
        goal: string;
      }>(ctx.db.query("SELECT * FROM planning_requests WHERE task_id = ?").get(task.id)),
      "row",
    );
    expect(request.status).toBe("pending");
    expect(request.goal).toContain("crash on empty input");
    expect(request.goal).toContain("TypeError");

    await conductor.tick(); // polls the reply, settles the draft
    const settled = mustExistRow(
      rowOf<{
        status: string;
        plan_id: string;
      }>(ctx.db.query("SELECT status, plan_id FROM planning_requests WHERE id = ?").get(request.id)),
      "row",
    );
    expect(settled.status).toBe("draft_created");
    const planned = mustExist(getTask(ctx.db, task.id), "getTask(ctx.db, task.id)");
    expect(planned.status).toBe("planned");
    expect(planned.plan_id).toBe(settled.plan_id);
    expect(listPlans(ctx.db).length).toBe(1);
    const notification = mustExistRow(
      rowOf<{
        status: string;
      }>(ctx.db.query("SELECT * FROM outbox WHERE topic = 'task.planned'").get()),
      "row",
    );
    expect(notification).not.toBeNull();
  });

  test("a task never gets a second planning request", async () => {
    const conductor = conductorWith(ctx, true);
    const task = addTask(ctx);
    ctx.runtime.scriptSession("rt-1", [
      { outcome: "ok", payload: { summary: fenced(PROPOSAL) } },
      { outcome: "ok", payload: { summary: fenced(PROPOSAL) } },
    ]);
    await conductor.tick();
    await conductor.tick();
    expect(await conductor.planNewTasks()).toBe(0);
    const requests = mustExistRow(
      rowOf<{
        n: number;
      }>(ctx.db.query("SELECT COUNT(*) AS n FROM planning_requests WHERE task_id = ?").get(task.id)),
      "row",
    );
    expect(requests.n).toBe(1);
  });

  test("the policy off does nothing", async () => {
    const conductor = conductorWith(ctx, false);
    addTask(ctx);
    await conductor.tick();
    const requests = mustExistRow(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM planning_requests").get()),
      "row",
    );
    expect(requests.n).toBe(0);
  });

  test("no attached session means no planning request", async () => {
    const detached = makeCtx();
    const conductor = conductorWith(detached, true);
    addTask(detached);
    expect(await conductor.planNewTasks()).toBe(0);
    expect(
      mustExistRow(rowOf<{ n: number }>(detached.db.query("SELECT COUNT(*) AS n FROM planning_requests").get()), "row")
        .n,
    ).toBe(0);
  });
});
