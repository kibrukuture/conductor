import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { statusPlans } from "#src/engine/status-model.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

const PAGE = readFileSync(join(process.cwd(), "src/app/status-card.html"), "utf8");

function durationSource(): string {
  const start = PAGE.indexOf("const durationText =");
  const end = PAGE.indexOf("const stepAria =", start);
  if (start < 0 || end < 0) throw new Error("durationText source is missing");
  return PAGE.slice(start, end);
}

describe("status live", () => {
  test("the elapsed formatter the page runs is honest", () => {
    const source = durationSource();
    const script = `${source}
console.log(JSON.stringify([durationText(0), durationText(59000), durationText(60000), durationText(125000), durationText(null)]));`;
    const outcome = Bun.spawnSync(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
    expect(outcome.exitCode).toBe(0);
    expect(JSON.parse(outcome.stdout.toString())).toEqual(["0s", "59s", "1m 00s", "2m 05s", null]);
  });

  test("a running step carries startedAt and its acceptance command", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "live",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [{ kind: "command", command: "true" }] }],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "step");
    ctx.db.query("UPDATE steps SET status = 'running', attempt_count = 1 WHERE id = ?").run(step.id);
    ctx.db
      .query(
        `INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, ended_at, created_at, updated_at)
         VALUES ('run-live', ?, ?, 1, 'running', 1000, NULL, 1000, 1000)`,
      )
      .run(step.id, ctx.sessionId);

    const view = mustExist(statusPlans(ctx.db, ctx.clock.now())[0], "plan");
    const live = mustExist(
      view.steps.find((entry) => entry.key === "s1"),
      "live step",
    );
    expect(live.status).toBe("running");
    expect(live.startedAt).toBe(1000);
    expect(live.endedAt).toBeNull();
    expect(live.durationMs).toBeNull();
    expect(live.acceptance).toBe("true");
    expect(live.check).toBe("mixed");
    expect(view.currentStepId).toBe(step.id);
  });

  test("rows are keyed and the clock ticks client side, not from the snapshot", () => {
    expect(PAGE).toContain("data-step-id");
    expect(PAGE).toContain("step().id");
    expect(PAGE).toContain("Index");
    expect(PAGE).toContain("durationText(clock() - step.startedAt)");
    expect(PAGE).toContain("setInterval(() => setClock(Date.now()), 1000)");
    expect(PAGE).not.toContain("lastAction");
  });
});
