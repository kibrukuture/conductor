import { beforeEach, describe, expect, test } from "bun:test";
import { type CliContext, runCli } from "#src/app/cli.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx, type TestCtx, THREE_STEPS } from "#test/helpers.ts";

describe("cli", () => {
  let ctx: TestCtx;
  let output: string[];
  let cli: CliContext;
  beforeEach(() => {
    ctx = makeCtx();
    output = [];
    cli = {
      conductor: ctx.conductor,
      config: DEFAULT_CONFIG,
      db: ctx.db,
      out: (text) => output.push(text),
      err: (text) => output.push(text),
    };
  });

  const run = async (...argv: string[]) => {
    output = [];
    const code = await runCli(argv, cli);
    let json: any = null;
    if (output.length) {
      try {
        json = JSON.parse(output.join("\n"));
      } catch {
        json = output.join("\n");
      }
    }
    return { code, json };
  };

  test("status reports daemon state", async () => {
    const { code, json } = await run("status");
    expect(code).toBe(0);
    expect(json.daemon).toBe("daemon-a");
    expect(json.killed).toBe(false);
  });

  test("classify explains a request", async () => {
    const { json } = await run("classify", "Check", "Sentry", "for", "new", "errors", "and", "fix", "them");
    expect(json.score).toBeGreaterThanOrEqual(30);
    expect(json.reasons.length).toBeGreaterThan(0);
  });

  test("attach, plan create, show and approve", async () => {
    await run("attach", ctx.sessionId);
    expect(ctx.db.query("SELECT attached_at FROM sessions WHERE id = ?").get(ctx.sessionId)).toBeTruthy();

    const created = await run(
      "plan",
      "create",
      "--session",
      ctx.sessionId,
      "--title",
      "cli plan",
      "--goal",
      "build it",
      "--steps",
      JSON.stringify(THREE_STEPS),
    );
    const planId = created.json.id;
    expect(planId).toBeTruthy();

    const shown = await run("plan", "show", planId);
    expect(shown.json.steps.length).toBe(3);

    ctx.conductor.submitPlan(planId);
    const approved = await run("plan", "approve", planId);
    expect(approved.json.status).toBe("approved");
    expect(mustExist(getPlan(ctx.db, planId), "getPlan(ctx.db, planId)").status).toBe("active");
  });

  test("stop engages the kill switch and resume clears it", async () => {
    const stopped = await run("stop", "--reason", "testing");
    expect(stopped.json.stopped).toBe(true);
    expect(ctx.conductor.isKilled()).toBe(true);
    const resumed = await run("resume");
    expect(resumed.json.resumed).toBe(true);
    expect(ctx.conductor.isKilled()).toBe(false);
  });

  test("doctor checks the database and environment", async () => {
    const { json } = await run("doctor");
    expect(json.ok).toBe(true);
    const checks = json.checks as { check: string; ok: boolean }[];
    expect(checks.find((c) => c.check === "database_integrity")?.ok).toBe(true);
  });

  test("an unknown command exits 2", async () => {
    const { code } = await run("nonsense");
    expect(code).toBe(2);
  });
});
