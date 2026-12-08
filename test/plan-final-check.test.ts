import { describe, expect, test } from "bun:test";
import { auditPlans, missingProofPlans, refusedBrowserCommands } from "#scripts/plan-final-check.ts";

const CLEAN = JSON.stringify([{ kind: "command", command: "bun test --parallel=1 && bun run lint:strict" }]);
const BROWSER = JSON.stringify([{ kind: "command", command: "bun test test/browser-dogfood.test.ts" }]);

describe("plan final check", () => {
  test("a browser command in a final check is refused", () => {
    expect(refusedBrowserCommands(BROWSER)).toEqual(["bun test test/browser-dogfood.test.ts"]);
    expect(refusedBrowserCommands(CLEAN)).toEqual([]);
  });

  test("an active plan that changes a proof area needs its own proof step", () => {
    const browserPlan = {
      id: "plan-a",
      status: "active",
      finalCheckJson: CLEAN,
      steps: [
        {
          planId: "plan-a",
          title: "Change the browser proof",
          description: "refactor chromium launch",
          acceptanceJson: JSON.stringify([{ kind: "command", command: "bun test test/browser-proof.test.ts" }]),
        },
      ],
    };
    expect(missingProofPlans([browserPlan])).toEqual(["plan-a"]);

    const withProof = {
      ...browserPlan,
      steps: [
        ...browserPlan.steps,
        {
          planId: "plan-a",
          title: "Run the proof",
          description: "run the real browser proof once",
          acceptanceJson: JSON.stringify([{ kind: "command", command: "bun run proof:browser" }]),
        },
      ],
    };
    expect(missingProofPlans([withProof])).toEqual([]);
    expect(auditPlans([withProof])).toEqual({ refused: [], missingProof: [] });
  });

  test("a terminal plan is history and keeps its browser final check", () => {
    const done = {
      id: "plan-old",
      status: "done",
      finalCheckJson: BROWSER,
      steps: [],
    };
    expect(missingProofPlans([done])).toEqual([]);
    expect(auditPlans([done]).refused).toHaveLength(1);
  });
});
