import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getActiveLease } from "#src/capabilities/leases/index.ts";
import { listSessions } from "#src/capabilities/sessions/index.ts";
import { openRegistry } from "#src/engine/registry.ts";
import { listPlans } from "#src/engine/store.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";
import { errorOf } from "#test/checked-reads.ts";

function config(dir: string): ConductorConfig {
  return {
    ...DEFAULT_CONFIG,
    databasePath: join(dir, "default.db"),
    databases: { alpha: join(dir, "alpha.db"), beta: join(dir, "beta.db") },
  };
}

function runtime(): FakeRuntime {
  const fake = new FakeRuntime();
  for (const id of ["rt-a", "rt-b"]) fake.addSession(id, "ws");
  return fake;
}

const STEPS = [{ key: "one", title: "One", description: "Do one thing" }];

describe("registry isolation", () => {
  test("two databases hold independent plans, leases and sessions", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-isolation-"));
    const registry = openRegistry(config(dir), {
      runtime: runtime(),
      workspaceRoot: join(dir, "project"),
      ownerId: "daemon-a",
    });
    const alpha = registry.get("alpha");
    const beta = registry.get("beta");

    const wsA = mustExist(alpha.registerWorkspace({ name: "A", rootPath: "/tmp/a" }), "alpha workspace");
    const sesA = alpha.ensureSession({ workspaceId: wsA.id, runtimeSessionId: "rt-a" });
    alpha.attachSession(sesA.id, "tester");
    const wsB = mustExist(beta.registerWorkspace({ name: "B", rootPath: "/tmp/b" }), "beta workspace");
    const sesB = beta.ensureSession({ workspaceId: wsB.id, runtimeSessionId: "rt-b" });
    beta.attachSession(sesB.id, "tester");

    const planA = alpha.createPlan({ sessionId: sesA.id, title: "alpha plan", goal: "alpha goal", steps: STEPS });
    const planB = beta.createPlan({ sessionId: sesB.id, title: "beta plan", goal: "beta goal", steps: STEPS });

    // Plans live only in their own database.
    expect(listPlans(alpha.db).map((plan) => plan.id)).toEqual([planA.id]);
    expect(listPlans(beta.db).map((plan) => plan.id)).toEqual([planB.id]);
    expect(mustExist(listPlans(alpha.db)[0], "alpha plan").goal).toBe("alpha goal");
    expect(mustExist(listPlans(beta.db)[0], "beta plan").goal).toBe("beta goal");

    // A lease in one is invisible in the other.
    expect(getActiveLease(alpha.db, sesA.id)?.owner_id).toBe("daemon-a");
    expect(getActiveLease(beta.db, sesA.id)).toBeNull();
    expect(getActiveLease(alpha.db, sesB.id)).toBeNull();
    expect(getActiveLease(beta.db, sesB.id)?.owner_id).toBe("daemon-a");

    // Sessions are per database too.
    expect(listSessions(alpha.db).map((session) => session.id)).toEqual([sesA.id]);
    expect(listSessions(beta.db).map((session) => session.id)).toEqual([sesB.id]);

    // Reading a session from the wrong database is a typed error.
    expect(registry.session("alpha", sesA.id).id).toBe(sesA.id);
    try {
      registry.session("beta", sesA.id);
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConductorError);
      expect(errorOf(error).code).toBe("not_found");
    }

    // The configured names are exposed.
    expect(registry.names()).toEqual(["alpha", "beta", "default"]);

    registry.closeAll();
  });

  test("reopening the same paths sees the written plan", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-isolation-"));
    const first = openRegistry(config(dir), {
      runtime: runtime(),
      workspaceRoot: join(dir, "project"),
      ownerId: "daemon-a",
    });
    const alpha = first.get("alpha");
    const workspace = mustExist(alpha.registerWorkspace({ name: "A", rootPath: "/tmp/a" }), "alpha workspace");
    const session = alpha.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-a" });
    alpha.attachSession(session.id, "tester");
    const plan = alpha.createPlan({
      sessionId: session.id,
      title: "durable",
      goal: "durable goal",
      steps: STEPS,
    });
    first.closeAll();

    const second = openRegistry(config(dir), {
      runtime: runtime(),
      workspaceRoot: join(dir, "project"),
      ownerId: "daemon-a",
    });
    const reopened = mustExist(
      listPlans(second.get("alpha").db).find((candidate) => candidate.id === plan.id),
      "reopened plan",
    );
    expect(reopened.goal).toBe("durable goal");
    expect(listPlans(second.get("beta").db)).toEqual([]);
    second.closeAll();
  });
});
