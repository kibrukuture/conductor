import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { startHttpServer } from "#src/app/http.ts";
import { openRegistry, type Registry } from "#src/engine/registry.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { decoded, jsonObject } from "#test/checked-reads.ts";
import { pendingApproval } from "#test/conductor-fixture.ts";

const TOKEN = "registry-token";

function config(dir: string): ConductorConfig {
  return {
    ...DEFAULT_CONFIG,
    databasePath: join(dir, "default.db"),
    databases: { alpha: join(dir, "alpha.db"), beta: join(dir, "beta.db") },
  };
}

describe("registry HTTP routing", () => {
  let registry: Registry;
  let server: ReturnType<typeof startHttpServer>;
  let base: string;

  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-registry-http-"));
    const runtime = new FakeRuntime();
    runtime.addSession("rt-alpha", "ws");
    registry = openRegistry(config(dir), { workspaceRoot: join(dir, "project"), runtime });
    // Distinguish the databases: alpha has one pending approval, the others none.
    const alpha = registry.get("alpha");
    const workspace = mustExist(
      alpha.registerWorkspace({ name: "A", rootPath: "/tmp/a" }),
      "alpha.registerWorkspace({ name:  A , rootPath:  /t",
    );
    const session = alpha.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-alpha" });
    alpha.attachSession(session.id, "tester");
    const plan = alpha.createPlan({
      sessionId: session.id,
      title: "alpha plan",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    alpha.submitPlan(plan.id);
    pendingApproval(alpha, Date.now(), session.id);
    server = startHttpServer(registry.get(), { token: TOKEN, port: 0, registry });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    void server.stop(true);
    registry.closeAll();
  });

  const get = (path: string, token: boolean = true) =>
    fetch(`${base}${path}`, token ? { headers: { authorization: `Bearer ${TOKEN}` } } : {});

  test("a prefixed request answers from the named database", async () => {
    const response = await get("/alpha/status");
    expect(response.status).toBe(200);
    const body = await jsonObject(response);
    expect(body["pending_approvals"]).toBe(1);
  });

  test("an unprefixed request answers from the default database", async () => {
    const response = await get("/status");
    expect(response.status).toBe(200);
    const body = await jsonObject(response);
    expect(body["pending_approvals"]).toBe(0);
  });

  test("the default database can also be named explicitly", async () => {
    const named = decoded(await (await get("/default/status")).json(), z.object({ pending_approvals: z.number() }));
    const plain = decoded(await (await get("/status")).json(), z.object({ pending_approvals: z.number() }));
    expect(named).toEqual(plain);
  });

  test("an unknown database prefix is a typed 404", async () => {
    const response = await get("/nope/status");
    expect(response.status).toBe(404);
    const body = decoded(
      await response.json(),
      z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
    );
    expect(body.error.code).toBe("not_found");
    expect(body.error.message).toContain("unknown database");
  });

  test("a missing token is a 401, even for a named database", async () => {
    expect((await get("/alpha/status", false)).status).toBe(401);
    expect((await get("/status", false)).status).toBe(401);
  });

  test("a POST body is forwarded to the named database", async () => {
    const response = await fetch(`${base}/beta/plans`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "missing", title: "t", goal: "g", steps: [] }),
    });
    // The named database answers: its session does not exist, so 404, not 401.
    expect(response.status).toBe(404);
  });
});
