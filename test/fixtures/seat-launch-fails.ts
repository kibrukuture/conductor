import { allocateSeat } from "#src/capabilities/sessions/index.ts";
import { makeCtx } from "#test/helpers.ts";

const ctx = makeCtx({ attach: true });
const plan = ctx.conductor.createPlan({
  sessionId: ctx.sessionId,
  title: "seat launch fails",
  goal: "goal",
  steps: [
    {
      key: "s1",
      title: "s1",
      description: "s1",
      acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
    },
  ],
});

ctx.runtime.createSession = () => Promise.reject(new Error("seat launch refused"));

// The launch error escapes: the command exits 1 and no fallback runs on the parent.
await allocateSeat(ctx.conductor, plan.id);
