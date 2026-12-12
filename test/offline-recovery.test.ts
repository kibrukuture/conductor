import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { isNetworkError, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { makeCtx, pendingApproval } from "#test/conductor-fixture.ts";

describe("network error classification", () => {
  test("recognizes offline failures", () => {
    for (const message of [
      "fetch failed",
      "getaddrinfo ENOTFOUND api.linear.app",
      "EAI_AGAIN",
      "connect ECONNREFUSED 127.0.0.1:443",
      "socket hang up",
      "The operation timed out (ETIMEDOUT)",
    ]) {
      expect(isNetworkError(new Error(message))).toBe(true);
    }
  });

  test("does not treat real failures as offline", () => {
    for (const message of ["UNIQUE constraint failed: tasks.dedupe_key", "invalid_input: bad plan", "exit 2"]) {
      expect(isNetworkError(new Error(message))).toBe(false);
    }
    expect(isNetworkError(undefined)).toBe(false);
  });

  test("reads a nested cause", () => {
    const error = new Error("request failed", { cause: new Error("getaddrinfo EAI_AGAIN") });
    expect(isNetworkError(error)).toBe(true);
  });
});

describe("outbox during an outage", () => {
  test("an offline failure backs off five minutes and never dead-letters", async () => {
    const ctx = makeCtx({ attach: true });
    const offline: { id: string; send: () => Promise<void> } = {
      id: "offline",
      send: async () => {
        await Promise.resolve();
        throw new Error("fetch failed");
      },
    };
    const conductor = new Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.runtime,
      ownerId: "daemon-a",
      workspaceRoot: ctx.root,
      notifiers: [offline],
    });
    pendingApproval(conductor, ctx.clock.now(), ctx.sessionId);
    await conductor.processOutbox();

    const first = mustExistRow(
      checkedRow(
        z.object({ status: z.string(), attempts: z.number(), available_at: z.number() }),
        ctx.db.query("SELECT status, attempts, available_at FROM outbox LIMIT 1").get(),
      ),
      "row",
    );
    expect(first.status).toBe("pending");
    expect(first.available_at - ctx.clock.now()).toBeGreaterThanOrEqual(5 * 60_000 - 1000);

    // Keep failing for a simulated two hours: it stays pending, never failed.
    for (let i = 0; i < 12; i++) {
      ctx.clock.advance(5 * 60_000);
      await conductor.processOutbox();
    }
    const later = mustExistRow(
      checkedRow(
        z.object({ status: z.string(), attempts: z.number() }),
        ctx.db.query("SELECT status, attempts FROM outbox LIMIT 1").get(),
      ),
      "row",
    );
    expect(later.status).toBe("pending");
    expect(later.attempts).toBeGreaterThan(10);
  });

  test("a non-network failure still dead-letters at the cap", async () => {
    const ctx = makeCtx({ attach: true });
    const broken: { id: string; send: () => Promise<void> } = {
      id: "broken",
      send: async () => {
        await Promise.resolve();
        throw new Error("invalid payload");
      },
    };
    const conductor = new Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.runtime,
      ownerId: "daemon-a",
      workspaceRoot: ctx.root,
      notifiers: [broken],
    });
    pendingApproval(conductor, ctx.clock.now(), ctx.sessionId);
    for (let i = 0; i < 12; i++) {
      ctx.db.query("UPDATE outbox SET available_at = 0 WHERE status = 'pending'").run();
      await conductor.processOutbox();
    }
    const row = mustExistRow(
      checkedRow(z.object({ status: z.string() }), ctx.db.query("SELECT status FROM outbox LIMIT 1").get()),
      "row",
    );
    expect(row.status).toBe("dead_letter");
  });
});

describe("durability", () => {
  test("FULL is set when configured, NORMAL by default", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-durable-"));
    const normal = openDatabase(join(dir, "normal.db"));
    expect(
      mustExistRow(checkedRow(z.object({ synchronous: z.number() }), normal.query("PRAGMA synchronous").get()), "row")
        .synchronous,
    ).toBe(1);
    normal.close();
    const full = openDatabase(join(dir, "full.db"), { synchronous: "FULL" });
    expect(
      mustExistRow(checkedRow(z.object({ synchronous: z.number() }), full.query("PRAGMA synchronous").get()), "row")
        .synchronous,
    ).toBe(2);
    full.close();
  });
});
