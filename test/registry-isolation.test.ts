import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listCampaigns } from "#src/capabilities/campaigns/index.ts";
import { getActiveLease } from "#src/capabilities/leases/index.ts";
import { listSessions } from "#src/capabilities/sessions/index.ts";
import { openRegistry } from "#src/engine/registry.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";
import { errorOf } from "#test/helpers.ts";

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

describe("registry isolation", () => {
  test("two databases hold independent campaigns, leases and sessions", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-isolation-"));
    const registry = openRegistry(config(dir), { runtime: runtime(), workspaceRoot: dir, ownerId: "daemon-a" });
    const alpha = registry.get("alpha");
    const beta = registry.get("beta");

    const wsA = mustExist(
      alpha.registerWorkspace({ name: "A", rootPath: "/tmp/a" }),
      "alpha.registerWorkspace({ name:  A , rootPath:  /t",
    );
    const sesA = alpha.ensureSession({ workspaceId: wsA.id, runtimeSessionId: "rt-a" });
    alpha.attachSession(sesA.id, "tester");
    const wsB = mustExist(
      beta.registerWorkspace({ name: "B", rootPath: "/tmp/b" }),
      "beta.registerWorkspace({ name:  B , rootPath:  /tm",
    );
    const sesB = beta.ensureSession({ workspaceId: wsB.id, runtimeSessionId: "rt-b" });
    beta.attachSession(sesB.id, "tester");

    const campA = alpha.startCampaign({ workspaceId: wsA.id, sessionId: sesA.id, goal: "alpha goal", maxPlans: 3 });
    const campB = beta.startCampaign({ workspaceId: wsB.id, sessionId: sesB.id, goal: "beta goal", maxPlans: 3 });
    beta.db.query("UPDATE campaigns SET status = 'paused' WHERE id = ?").run(campB.id);

    // Campaigns live only in their own database.
    expect(listCampaigns(alpha.db).map((c) => c.id)).toEqual([campA.id]);
    expect(listCampaigns(beta.db).map((c) => c.id)).toEqual([campB.id]);
    expect(mustExist(listCampaigns(alpha.db)[0], "listCampaigns(alpha.db)[0]").status).toBe("active");
    expect(mustExist(listCampaigns(beta.db)[0], "listCampaigns(beta.db)[0]").status).toBe("paused");
    expect(mustExist(listCampaigns(alpha.db)[0], "listCampaigns(alpha.db)[0]").goal).toBe("alpha goal");

    // A lease in one is invisible in the other.
    expect(getActiveLease(alpha.db, sesA.id)?.owner_id).toBe("daemon-a");
    expect(getActiveLease(beta.db, sesA.id)).toBeNull();
    expect(getActiveLease(alpha.db, sesB.id)).toBeNull();
    expect(getActiveLease(beta.db, sesB.id)?.owner_id).toBe("daemon-a");

    // Sessions are per database too.
    expect(listSessions(alpha.db).map((s) => s.id)).toEqual([sesA.id]);
    expect(listSessions(beta.db).map((s) => s.id)).toEqual([sesB.id]);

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

  test("reopening the same paths sees the written campaign", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-isolation-"));
    const first = openRegistry(config(dir), { runtime: runtime(), workspaceRoot: dir, ownerId: "daemon-a" });
    const alpha = first.get("alpha");
    const workspace = mustExist(
      alpha.registerWorkspace({ name: "A", rootPath: "/tmp/a" }),
      "alpha.registerWorkspace({ name:  A , rootPath:  /t",
    );
    const session = alpha.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-a" });
    const campaign = alpha.startCampaign({
      workspaceId: workspace.id,
      sessionId: session.id,
      goal: "durable",
      maxPlans: 2,
    });
    first.closeAll();

    const second = openRegistry(config(dir), { runtime: runtime(), workspaceRoot: dir, ownerId: "daemon-a" });
    const reopened = mustExist(
      listCampaigns(second.get("alpha").db).find((c) => c.id === campaign.id),
      "listCampaigns(second.get( alpha ).db).find((c) =>",
    );
    expect(reopened.goal).toBe("durable");
    expect(listCampaigns(second.get("beta").db)).toEqual([]);
    second.closeAll();
  });
});
