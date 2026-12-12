import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { startHttpServer } from "#src/app/http.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { pendingApproval, projectDir } from "#test/conductor-fixture.ts";

const PROJECT_ROOT = projectDir();

function conductorWith(overrides: Partial<ConductorConfig> = {}) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const conductor = new Conductor({
    db,
    clock,
    runtime: new FakeRuntime({ now: () => clock.now() }),
    ownerId: "daemon-a",
    workspaceRoot: PROJECT_ROOT,
    config: { ...DEFAULT_CONFIG, ...overrides },
  });
  return { db, clock, conductor };
}

const servers: ReturnType<typeof startHttpServer>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) void server.stop(true);
});

function server(conductor: Conductor, options: Record<string, unknown>) {
  const s = startHttpServer(conductor, { token: "t", port: 0, ...options });
  servers.push(s);
  return `http://127.0.0.1:${s.port}`;
}

describe("configurable tuning", () => {
  test("the dispatch batch size comes from config", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const runtime = new FakeRuntime({ now: () => clock.now() });
    for (const id of ["rt-1", "rt-2", "rt-3"]) runtime.addSession(id, "ws");
    const conductor = new Conductor({
      db,
      clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: PROJECT_ROOT,
      config: {
        ...DEFAULT_CONFIG,
        policy: { ...DEFAULT_CONFIG.policy },
        tuning: { ...DEFAULT_CONFIG.tuning, dispatchBatch: 1 },
      },
    });
    for (const id of ["rt-1", "rt-2", "rt-3"]) {
      const sessionWorkspace = mustExist(
        conductor.registerWorkspace({ name: id, rootPath: mkdtempSync(join(tmpdir(), `conductor-limits-${id}-`)) }),
        "conductor.registerWorkspace",
      );
      const session = conductor.ensureSession({ workspaceId: sessionWorkspace.id, runtimeSessionId: id });
      conductor.attachSession(session.id, "t");
      const plan = conductor.createPlan({
        sessionId: session.id,
        title: "p",
        goal: "g",
        steps: [{ key: "s", title: "s", description: "d", acceptance: [] }],
      });
      conductor.submitPlan(plan.id);
    }
    expect(await conductor.dispatchReadySteps()).toBe(1);
  });
});

describe("configurable limits", () => {
  test("the retry attempt cap comes from config", async () => {
    const ctx = conductorWith({ retry: { baseMs: 1, maxMs: 2, maxAttempts: 2, offlineMs: 1 } });
    const notifier = {
      id: "broken",
      send: async () => {
        await Promise.resolve();
        throw new Error("invalid payload");
      },
    };
    const conductor = new Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.conductor.runtime,
      ownerId: "daemon-a",
      workspaceRoot: PROJECT_ROOT,
      notifiers: [notifier],
      config: { ...DEFAULT_CONFIG, retry: { baseMs: 1, maxMs: 2, maxAttempts: 2, offlineMs: 1 } },
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "w", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  w , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    pendingApproval(conductor, ctx.clock.now(), session.id);
    for (let i = 0; i < 5; i++) {
      ctx.db.query("UPDATE outbox SET available_at = 0 WHERE status = 'pending'").run();
      await conductor.processOutbox();
    }
    const row = mustExistRow(
      checkedRow(
        z.object({ status: z.string(), attempts: z.number() }),
        ctx.db.query("SELECT status, attempts FROM outbox LIMIT 1").get(),
      ),
      "row",
    );
    expect(row.status).toBe("dead_letter");
    expect(row.attempts).toBe(1);
  });

  test("the body limit comes from the server options", async () => {
    const ctx = conductorWith();
    const base = server(ctx.conductor, { maxBodyBytes: 10, webhookSecrets: { linear: "secret" } });
    const response = await fetch(`${base}/webhooks/linear`, {
      method: "POST",
      headers: { "x-webhook-secret": "secret", "content-type": "application/json" },
      body: JSON.stringify({ data: { id: "i1", identifier: "A-1", title: "a long title", updatedAt: "t" } }),
    });
    expect(response.status).toBe(413);
  });

  test("the webhook freshness window comes from the server options", async () => {
    const ctx = conductorWith();
    const secret = "slack-secret";
    const body = JSON.stringify({ type: "url_verification", challenge: "c1" });
    // 30 minutes old: rejected with the default 5 minutes, accepted with an hour.
    const timestamp = String(Math.floor(ctx.clock.now() / 1000) - 1800);
    const signature = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
    const post = (base: string) =>
      fetch(`${base}/webhooks/slack`, {
        method: "POST",
        headers: { "x-slack-signature": signature, "x-slack-request-timestamp": timestamp },
        body,
      });

    const strict = server(ctx.conductor, { webhookSecrets: { slack: secret } });
    expect((await post(strict)).status).toBe(401);

    const loose = server(ctx.conductor, { webhookSecrets: { slack: secret }, webhookFreshnessSeconds: 3600 });
    expect((await post(loose)).status).toBe(200);
  });
});
