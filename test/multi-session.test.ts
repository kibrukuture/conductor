import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { standInCompliantCheck } from "#test/helpers.ts";

describe("generalization: many sessions and workspaces in one Conductor", () => {
  test("two plans in two workspaces run concurrently and stay isolated", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const roots = [mkdtempSync(join(tmpdir(), "conductor-a-")), mkdtempSync(join(tmpdir(), "conductor-b-"))];
    const runtime = new FakeRuntime({
      now: () => clock.now(),
      onPrompt: (sessionId, prompt) => {
        const key = /## Current step\n(\w+):/.exec(prompt)?.[1];
        const root = sessionId === "rt-a" ? mustExist(roots[0], "roots[0]") : mustExist(roots[1], "roots[1]");
        if (key === "a1") writeFileSync(join(root, "alpha.txt"), "alpha");
        if (key === "b1") writeFileSync(join(root, "beta.txt"), "beta");
      },
    });
    runtime.addSession("rt-a", "ws-a");
    runtime.addSession("rt-b", "ws-b");
    const conductor = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: mustExist(roots[0], "roots[0]"),
      config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true } },
    });
    const wsA = mustExist(
      conductor.registerWorkspace({ name: "a", rootPath: mustExist(roots[0], "roots[0]") }),
      "conductor.registerWorkspace({ name:  a , rootPath:",
    );
    const wsB = mustExist(
      conductor.registerWorkspace({ name: "b", rootPath: mustExist(roots[1], "roots[1]") }),
      "conductor.registerWorkspace({ name:  b , rootPath:",
    );
    const sessionA = conductor.ensureSession({ workspaceId: wsA.id, runtimeSessionId: "rt-a" });
    const sessionB = conductor.ensureSession({ workspaceId: wsB.id, runtimeSessionId: "rt-b" });
    conductor.attachSession(sessionA.id, "tester");
    conductor.attachSession(sessionB.id, "tester");

    const planA = conductor.createPlan({
      sessionId: sessionA.id,
      title: "A",
      goal: "write alpha",
      steps: [
        {
          key: "a1",
          title: "alpha",
          description: "write alpha.txt",
          acceptance: [{ kind: "file", path: "alpha.txt", contains: "alpha" }],
        },
      ],
    });
    const planB = conductor.createPlan({
      sessionId: sessionB.id,
      title: "B",
      goal: "write beta",
      steps: [
        {
          key: "b1",
          title: "beta",
          description: "write beta.txt",
          acceptance: [{ kind: "file", path: "beta.txt", contains: "beta" }],
        },
      ],
    });
    conductor.submitPlan(planA.id);
    conductor.submitPlan(planB.id);

    for (
      let i = 0;
      i < 10 &&
      (mustExist(getPlan(db, planA.id), "getPlan(db, planA.id)").status !== "done" ||
        mustExist(getPlan(db, planB.id), "getPlan(db, planB.id)").status !== "done");
      i++
    ) {
      await conductor.tick();
    }

    expect(mustExist(getPlan(db, planA.id), "getPlan(db, planA.id)").status).toBe("done");
    expect(mustExist(getPlan(db, planB.id), "getPlan(db, planB.id)").status).toBe("done");
    expect(mustExist(getPlanSteps(db, planA.id)[0], "getPlanSteps(db, planA.id)[0]").status).toBe("done");
    expect(mustExist(getPlanSteps(db, planB.id)[0], "getPlanSteps(db, planB.id)[0]").status).toBe("done");
    const runs = listRuns(db);
    expect(runs.length).toBe(2);
    expect(new Set(runs.map((r) => r.session_id)).size).toBe(2);
    // Each plan's prompt pointed at its own workspace.
    expect(runs.find((r) => r.session_id === sessionA.id)).toBeDefined();
    expect(runs.find((r) => r.session_id === sessionB.id)).toBeDefined();
  });
});
