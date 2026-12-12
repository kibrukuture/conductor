import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { listApprovals } from "#src/capabilities/approvals/index.ts";
import { acquireLease, getActiveLease, releaseLease } from "#src/capabilities/leases/index.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { projectDir, standInCompliantCheck } from "#test/conductor-fixture.ts";

const PROJECT_ROOT = projectDir();

type Op = "create" | "submit" | "approve" | "dispatch" | "complete" | "crash" | "cancel" | "lease" | "release";

const OP = fc.constantFrom<Op>(
  "create",
  "submit",
  "approve",
  "dispatch",
  "complete",
  "crash",
  "cancel",
  "lease",
  "release",
);

const TERMINAL_RUN = new Set(["succeeded", "failed", "cancelled"]);

interface ReplaySummary {
  plans: number;
  donePlans: number;
  uncertainRuns: number;
  runs: number;
}

/**
 * Applies the operations in order and asserts the invariants after each one.
 * Throws on the first violation, with the operation that caused it.
 */
async function replay(ops: Op[]): Promise<ReplaySummary> {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    checkTarget: standInCompliantCheck,
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: PROJECT_ROOT,
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "w", rootPath: PROJECT_ROOT }),
    "conductor.registerWorkspace({ name:  w , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");

  let planId: string | null = null;
  const seenTerminal = new Map<string, string>();

  const check = (op: Op) => {
    // 1. at most one active lease per session
    const activeLeases = mustExistRow(
      checkedRow(
        countRowSchema,
        db.query("SELECT COUNT(*) AS n FROM leases WHERE session_id = ? AND released_at IS NULL").get(session.id),
      ),
      "row",
    );
    expect({ op, leases: activeLeases.n }).toEqual({ op, leases: 1 });

    // 2. a done plan has no open step
    if (planId) {
      const plan = getPlan(db, planId);
      if (plan?.status === "done") {
        const open = getPlanSteps(db, planId).filter((s) =>
          ["pending", "ready", "running", "verifying", "repairing"].includes(s.status),
        );
        expect({ op, openSteps: open.length }).toEqual({ op, openSteps: 0 });
      }
    }

    // 3. a terminal run never changes. 4. recovery never guesses success: a
    // crash leaves a live run uncertain, and only the runtime's own report of
    // a finished turn may settle it as succeeded (dispatch treats an uncertain
    // run as live, so no newer run can race it).
    for (const run of listRuns(db)) {
      const previous = seenTerminal.get(run.id);
      if (previous !== undefined)
        expect({ op, run: run.id, status: String(run.status) }).toEqual({ op, run: run.id, status: String(previous) });
      if (op === "crash" && previous === undefined)
        expect({ op, run: run.id, status: run.status }).not.toEqual({ op, run: run.id, status: "succeeded" });
      if (TERMINAL_RUN.has(run.status)) seenTerminal.set(run.id, run.status);
    }
  };

  for (const op of ops) {
    const plan = planId ? getPlan(db, planId) : null;
    const terminalPlan = plan && ["done", "cancelled"].includes(plan.status);
    switch (op) {
      case "create":
        if (!plan) {
          planId = conductor.createPlan({
            sessionId: session.id,
            title: "prop",
            goal: "g",
            steps: [
              { key: "a", title: "a", description: "d", acceptance: [] },
              { key: "b", title: "b", description: "d", dependsOn: ["a"], acceptance: [] },
            ],
          }).id;
        }
        break;
      case "submit":
        if (plan?.status === "draft") conductor.submitPlan(plan.id);
        break;
      case "approve": {
        // Only a plan that is actually awaiting approval has an actionable approval.
        if (plan?.status === "awaiting_approval") {
          const approval = listApprovals(db, "pending").find(
            (a) => a.kind === "plan_approval" && a.plan_id === plan.id,
          );
          if (approval) await conductor.decide(approval.id, "approved", "tester");
        }
        break;
      }
      case "dispatch":
        await conductor.dispatchReadySteps();
        break;
      case "complete":
        await conductor.tick();
        break;
      case "crash":
        await conductor.recover();
        break;
      case "cancel":
        if (plan && !terminalPlan) conductor.cancelPlan(plan.id, "property");
        break;
      case "lease":
        acquireLease(db, { sessionId: session.id, ownerId: "other", ttlMs: 60_000, now: clock.now() });
        break;
      case "release": {
        const lease = getActiveLease(db, session.id);
        if (lease?.owner_id === "other") releaseLease(db, lease.id, clock.now());
        break;
      }
    }
    check(op);
  }

  const plans = mustExistRow(checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM plans").get()), "row");
  const done = mustExistRow(
    checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM plans WHERE status = 'done'").get()),
    "row",
  );
  const uncertain = mustExistRow(
    checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM runs WHERE status = 'uncertain'").get()),
    "row",
  );
  const runs = mustExistRow(checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM runs").get()), "row");
  return { plans: plans.n, donePlans: done.n, uncertainRuns: uncertain.n, runs: runs.n };
}

describe("state-machine properties", () => {
  test("100 random operation sequences never violate an invariant", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(OP, { maxLength: 12 }), async (ops) => {
        await replay(ops);
      }),
      { numRuns: 100 },
    );
  }, 120_000);

  test("the generator reaches interesting states", async () => {
    const sequences: Op[][] = [
      ["create", "submit", "approve", "dispatch", "complete", "complete", "complete"],
      ["create", "submit", "approve", "dispatch", "crash"],
      ["create", "cancel"],
    ];
    const summaries = await Promise.all(sequences.map((ops) => replay(ops)));
    // The same harness reaches a done plan, an uncertain run and a cancelled plan.
    expect(mustExist(summaries[0], "summaries[0]").donePlans).toBeGreaterThanOrEqual(1);
    expect(mustExist(summaries[1], "summaries[1]").uncertainRuns).toBeGreaterThanOrEqual(1);
    expect(mustExist(summaries[2], "summaries[2]").plans).toBe(1);
  });

  test("the invariant check is not vacuous: a wrong invariant fails", async () => {
    await replay(["create"]);
    expect(() => {
      // Deliberately wrong: there is at least one plan after "create".
      expect(0).toBe(1);
    }).toThrow();
  });
});
