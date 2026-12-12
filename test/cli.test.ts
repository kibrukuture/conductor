import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { type CliContext, runCli } from "#src/app/cli.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { decoded, messageOf, rejectionOf } from "#test/checked-reads.ts";
import { makeCtx, type TestCtx, THREE_STEPS } from "#test/conductor-fixture.ts";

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
    let json: unknown = null;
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
    const status = decoded(json, z.object({ daemon: z.string(), killed: z.boolean() }));
    expect(status.daemon).toBe("daemon-a");
    expect(status.killed).toBe(false);
  });

  test("classify explains a request", async () => {
    const { json } = await run("classify", "Check", "Sentry", "for", "new", "errors", "and", "fix", "them");
    const classification = decoded(json, z.object({ score: z.number(), reasons: z.array(z.unknown()) }));
    expect(classification.score).toBeGreaterThanOrEqual(30);
    expect(classification.reasons.length).toBeGreaterThan(0);
  });

  test("steps that are not valid are refused instead of read as none", async () => {
    for (const steps of ["[{", "{}", '[{"key":"a"}]']) {
      const refusal = await rejectionOf(run("plan", "create", "--session", ctx.sessionId, "--steps", steps));
      expect(messageOf(refusal)).toContain("steps must be an array of steps");
    }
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
    const planId = decoded(created.json, z.object({ id: z.string() })).id;
    expect(planId).toBeTruthy();

    const shown = await run("plan", "show", planId);
    expect(decoded(shown.json, z.object({ steps: z.array(z.unknown()) })).steps.length).toBe(3);

    ctx.conductor.submitPlan(planId);
    expect(mustExist(getPlan(ctx.db, planId), "getPlan(ctx.db, planId)").status).toBe("active");
  });

  test("stop engages the kill switch and resume clears it", async () => {
    const stopped = await run("stop", "--reason", "testing");
    expect(decoded(stopped.json, z.object({ stopped: z.boolean() })).stopped).toBe(true);
    expect(ctx.conductor.isKilled()).toBe(true);
    const resumed = await run("resume");
    expect(decoded(resumed.json, z.object({ resumed: z.boolean() })).resumed).toBe(true);
    expect(ctx.conductor.isKilled()).toBe(false);
  });

  test("doctor checks the database and environment", async () => {
    const { json } = await run("doctor");
    const doctor = decoded(
      json,
      z.object({ ok: z.boolean(), checks: z.array(z.object({ check: z.string(), ok: z.boolean() })) }),
    );
    expect(doctor.ok).toBe(true);
    expect(doctor.checks.find((c) => c.check === "database_integrity")?.ok).toBe(true);
  });

  test("an unknown command exits 2", async () => {
    const { code } = await run("nonsense");
    expect(code).toBe(2);
  });
});
