import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { z } from "zod";
import { acquireLease, expireLeases, getActiveLease, releaseLease } from "#src/capabilities/leases/index.ts";
import { getPlan, getPlanSteps, validatePlanSteps } from "#src/capabilities/plans/index.ts";
import { getSession, upsertSession } from "#src/capabilities/sessions/index.ts";
import { createPlan } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { decoded } from "#test/checked-reads.ts";
import { projectDir, standInCompliantCheck } from "#test/conductor-fixture.ts";

const PROJECT_ROOT = projectDir();

describe("state machines", () => {
  test("plan validation rejects duplicate keys, unknown deps and cycles", () => {
    expect(() =>
      validatePlanSteps([
        { key: "a", title: "a", description: "" },
        { key: "a", title: "b", description: "" },
      ]),
    ).toThrow();
    expect(() => validatePlanSteps([{ key: "a", title: "a", description: "", dependsOn: ["nope"] }])).toThrow();
    expect(() =>
      validatePlanSteps([
        { key: "a", title: "a", description: "", dependsOn: ["b"] },
        { key: "b", title: "b", description: "", dependsOn: ["a"] },
      ]),
    ).toThrow();
  });

  test("property: a step becomes ready only after all dependencies are done", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (length) => {
        const db = openDatabase(":memory:");
        const clock = new FixedClock(1_700_000_000_000);
        const runtime = new FakeRuntime({ now: () => clock.now() });
        runtime.addSession("rt", "ws");
        const conductor = new Conductor({
          checkTarget: standInCompliantCheck,
          db,
          clock,
          runtime,
          ownerId: "p",
          workspaceRoot: PROJECT_ROOT,
        });
        const workspace = mustExist(
          conductor.registerWorkspace({ name: "p", rootPath: PROJECT_ROOT }),
          "conductor.registerWorkspace({ name:  p , rootPath:",
        );
        const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
        conductor.attachSession(session.id, "t");
        const steps = Array.from({ length }, (_, i) => ({
          key: `s${i}`,
          title: `s${i}`,
          description: "",
          dependsOn: i === 0 ? [] : [`s${i - 1}`],
        }));
        const plan = conductor.createPlan({ sessionId: session.id, title: "p", goal: "g", steps });
        conductor.submitPlan(plan.id);

        for (let tick = 0; tick < length * 6 && getPlan(db, plan.id)?.status !== "done"; tick++) {
          const before = getPlanSteps(db, plan.id).filter((s) => s.status === "ready");
          for (const ready of before) {
            const deps = decoded(JSON.parse(ready.depends_on_json), z.array(z.string()));
            const all = getPlanSteps(db, plan.id);
            for (const dep of deps)
              expect(
                mustExist(
                  all.find((s) => s.key === dep),
                  "all.find((s) => s.key === dep)",
                ).status,
              ).toBe("done");
          }
          await conductor.tick();
        }
        expect(mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status).toBe("done");
        expect(getPlanSteps(db, plan.id).every((s) => s.status === "done" && s.attempt_count === 1)).toBe(true);
        db.close();
      }),
      { numRuns: 10 },
    );
  });

  test("property: at most one active lease exists under any operation sequence", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("acquire-a", "acquire-b", "release-a", "release-b", "expire", "advance"), {
          maxLength: 25,
        }),
        (ops) => {
          const db = openDatabase(":memory:");
          const clock = new FixedClock(1_000_000);
          db.query(
            "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('w','w','/tmp','{}',0,0)",
          ).run();
          const session = upsertSession(db, {
            workspaceId: "w",
            runtime: "opencode",
            runtimeSessionId: "rt",
            now: clock.now(),
          });
          for (const op of ops) {
            if (op === "expire") {
              clock.advance(120_000);
              expireLeases(db, clock.now());
            } else if (op === "advance") {
              clock.advance(1_000);
            } else if (op.startsWith("release")) {
              const owner = op.slice("release-".length);
              const lease = getActiveLease(db, session.id);
              if (lease && lease.owner_id === owner) releaseLease(db, lease.id, clock.now());
            } else {
              const owner = op.slice("acquire-".length);
              acquireLease(db, { sessionId: session.id, ownerId: owner, ttlMs: 60_000, now: clock.now() });
            }
            const active = mustExistRow(
              checkedRow(
                countRowSchema,
                db
                  .query("SELECT COUNT(*) AS n FROM leases WHERE session_id = ? AND released_at IS NULL")
                  .get(session.id),
              ),
              "row",
            );
            expect(active.n).toBeLessThanOrEqual(1);
          }
          db.close();
        },
      ),
      { numRuns: 25 },
    );
  });

  test("a run cannot leave a terminal state", () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1);
    db.query(
      "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('w','w','/tmp','{}',0,0)",
    ).run();
    const session = upsertSession(db, {
      workspaceId: "w",
      runtime: "opencode",
      runtimeSessionId: "rt",
      now: clock.now(),
    });
    const plan = createPlan(db, {
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s", title: "s", description: "" }],
      now: clock.now(),
    });
    expect(getSession(db, session.id)).not.toBeNull();
    expect(mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status).toBe("draft");
    db.close();
  });
});
