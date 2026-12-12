import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { messageOf, projectDir, rejectionOf } from "#test/helpers.ts";

const PROJECT_ROOT = projectDir();

function setup() {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const conductor = new Conductor({
    db,
    clock,
    runtime: new FakeRuntime({ now: () => clock.now() }),
    ownerId: "daemon-a",
    workspaceRoot: PROJECT_ROOT,
    config: DEFAULT_CONFIG,
  });
  return { db, clock, conductor };
}

describe("startT3Login", () => {
  test("returns the consent URL and a sign-in code, then audits the reauthorization", async () => {
    const { db, conductor } = setup();
    // A fake OAuth client: login resolves after the URL is captured, so the
    // method can return it without touching the real T3 server.
    let captured = "";
    const oauth = (capture: (url: string) => void) => ({
      login: async () => {
        captured = "http://consent.example/authorize?client_id=test";
        capture(captured);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { accessToken: "x", tokenType: "Bearer" };
      },
      load: () => null,
      save: () => {},
    });
    const result = await conductor.startT3Login({
      mcpUrl: "http://127.0.0.1:1/mcp",
      oauth,
      mintCode: () => ({ code: "TESTCODE", expiresAt: "2026-01-01T00:00:00Z" }),
    });
    expect(result.url).toContain("consent.example");
    expect(result.code).toBe("TESTCODE");
    expect(result.alreadyRunning).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const audit = checkedRows(
      z.object({ action: z.string() }),
      db.query("SELECT action FROM audit_log WHERE action = 'session.reauthorized'").all(),
    );
    expect(audit.length).toBe(1);
    expect(captured).toContain("authorize");
  });

  test("a login that ends without a URL rejects quickly", async () => {
    const { conductor } = setup();
    const oauth = () => ({
      login: async () => {
        await Promise.resolve();
        throw new Error("consent server unreachable");
      },
      load: () => null,
      save: () => {},
    });
    const started = Date.now();
    const failure = await rejectionOf(
      conductor.startT3Login({
        mcpUrl: "http://127.0.0.1:1/mcp",
        oauth,
        mintCode: () => ({ code: "A", expiresAt: "t" }),
      }),
    );
    expect(messageOf(failure)).toMatch(/before it produced a URL/);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
