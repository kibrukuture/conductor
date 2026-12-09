import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { explainDispatch } from "#src/capabilities/runs/index.ts";
import { allocateSeat, getSession } from "#src/capabilities/sessions/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

const ctx = makeCtx({ attach: true });

function makePlan(key: string) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: key,
    goal: key,
    steps: [
      {
        key: "s1",
        title: "s1",
        description: "s1",
        acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
      },
    ],
  });
}

async function activate(planId: string): Promise<void> {
  const submitted = ctx.conductor.submitPlan(planId);
  if (submitted.approval) await ctx.conductor.decide(submitted.approval.id, "approved", "tester");
}

const first = makePlan("busy");
const second = makePlan("peer");
const firstSeat = await allocateSeat(ctx.conductor, first.id);
await allocateSeat(ctx.conductor, second.id);
await activate(first.id);
await activate(second.id);
ctx.runtime.setSessionStatus(firstSeat.runtimeSessionId, "busy");

const facts = {
  db: ctx.db,
  config: ctx.conductor.config,
  now: ctx.conductor.now,
  runtime: ctx.conductor.runtime,
  runtimes: ctx.conductor.runtimes,
  ownerId: ctx.conductor.ownerId ?? "daemon-a",
  workspaceRoot: ctx.root,
  health: ctx.conductor.health,
  isKilled: () => false,
};
const firstStep = mustExist(getPlanSteps(ctx.db, first.id)[0], "step");
const secondStep = mustExist(getPlanSteps(ctx.db, second.id)[0], "step");
const blocked = await explainDispatch(facts, firstStep);
const allowed = await explainDispatch(facts, secondStep);
const origin = mustExist(getSession(ctx.db, ctx.sessionId), "session");

if (blocked.ok) throw new Error("the busy seat was dispatched");
if (blocked.gate !== "thread_busy") throw new Error(`wrong gate: ${blocked.gate}`);
if (!allowed.ok) throw new Error(`the peer seat was blocked: ${allowed.gate}`);
if (origin.thread_busy_since !== null) throw new Error("the origin session is busy");
if (mustExist(getPlan(ctx.db, first.id), "plan").session_id !== ctx.sessionId) {
  throw new Error("the busy plan moved off its origin session");
}

console.error(`refused ${first.id}: ${blocked.gate}; peer admitted; origin idle`);
process.exit(1);
