import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { boundaryTerms, isNegativeCriterion, lintStepAcceptance } from "#src/agent/acceptance.ts";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { asRecord, mustExist } from "#src/shared/core.ts";
import { decoded, toolResultOf } from "#test/checked-reads.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const STRONG: ConductorConfig = {
  ...DEFAULT_CONFIG,
  policy: { ...DEFAULT_CONFIG.policy, requireStrongAcceptance: true },
};

const positive = { kind: "command" as const, command: "bun test test/http.test.ts" };
const negative = { kind: "command" as const, command: "bun test test/http.test.ts", expectedExit: 1 };

describe("strong acceptance policy", () => {
  test("the deployment config turns it on", () => {
    const config: unknown = JSON.parse(readFileSync(join(process.cwd(), "conductor.json"), "utf8"));
    const configRecord = asRecord(config);
    const policy = asRecord(configRecord?.["policy"]);
    if (!policy) throw new Error("conductor.json has no policy block");
    expect(policy["requireStrongAcceptance"]).toBe(true);
  });

  test("boundary terms are found in prose", () => {
    expect(boundaryTerms("Expose the HTTP endpoint for approvals")).toEqual(["http", "endpoint"]);
    expect(boundaryTerms("Add an MCP tool and a CLI command")).toEqual(["mcp", "cli"]);
    expect(boundaryTerms("Handle the Slack webhook and OAuth callback")).toEqual(["webhook", "oauth"]);
    expect(boundaryTerms("Tighten the parser and name the helper")).toEqual([]);
  });

  test("a negative criterion is a failing command or a missing file", () => {
    expect(isNegativeCriterion(negative)).toBe(true);
    expect(isNegativeCriterion({ kind: "command", command: "bun test", expectedExit: 0 })).toBe(false);
    expect(isNegativeCriterion({ kind: "command", command: "bun test" })).toBe(false);
    expect(isNegativeCriterion({ kind: "file", path: "out.txt", exists: false })).toBe(true);
    expect(isNegativeCriterion({ kind: "file", path: "out.txt", contains: "ok" })).toBe(false);
  });

  test("the boundary rule only applies when the policy asks for it", () => {
    const step = { description: "Expose the HTTP endpoint", acceptance: [positive] };
    expect(lintStepAcceptance(step, { requireNegative: false }).level).toBe("ok");
    const strict = lintStepAcceptance(step, { requireNegative: true });
    expect(strict.level).toBe("warn");
    expect(strict.findings.map((entry) => entry.code)).toContain("missing_negative");
  });

  test("a negative criterion satisfies the boundary rule", () => {
    const step = { description: "Expose the HTTP endpoint", acceptance: [positive, negative] };
    expect(lintStepAcceptance(step, { requireNegative: true })).toEqual({ level: "ok", findings: [] });
  });

  test("a step with no boundary needs no negative criterion", () => {
    const step = { description: "Tighten the parser", acceptance: [positive] };
    expect(lintStepAcceptance(step, { requireNegative: true }).level).toBe("ok");
  });

  test("weak base criteria still fail next to a negative one", () => {
    const step = {
      description: "Expose the HTTP endpoint",
      acceptance: [{ kind: "command" as const, command: "grep -q ok out.txt" }, negative],
    };
    expect(lintStepAcceptance(step, { requireNegative: true }).findings.map((entry) => entry.code)).toContain(
      "weak_command",
    );
  });
});

describe("plan creation under the strong policy", () => {
  const plan = (steps: { key: string; title: string; description: string; acceptance: unknown[] }[]) => ({
    sessionId: "",
    title: "policy",
    goal: "prove acceptance",
    steps,
  });

  test("a boundary step without a negative criterion is refused", () => {
    const ctx = makeCtx({ attach: true, config: STRONG });
    const input = plan([{ key: "http", title: "HTTP", description: "Add the HTTP endpoint", acceptance: [positive] }]);
    expect(() => ctx.conductor.createPlan({ ...input, sessionId: ctx.sessionId })).toThrow(/weak acceptance/);
  });

  test("a boundary step with a negative criterion is accepted", () => {
    const ctx = makeCtx({ attach: true, config: STRONG });
    const created = ctx.conductor.createPlan({
      ...plan([{ key: "http", title: "HTTP", description: "Add the HTTP endpoint", acceptance: [positive, negative] }]),
      sessionId: ctx.sessionId,
    });
    expect(getPlanSteps(ctx.db, created.id).length).toBe(1);
  });

  test("a non-boundary step with real acceptance is accepted", () => {
    const ctx = makeCtx({ attach: true, config: STRONG });
    const created = ctx.conductor.createPlan({
      ...plan([{ key: "parser", title: "Parser", description: "Tighten the parser", acceptance: [positive] }]),
      sessionId: ctx.sessionId,
    });
    expect(getPlanSteps(ctx.db, created.id).length).toBe(1);
  });

  test("weak acceptance is refused, not warned", () => {
    const ctx = makeCtx({ attach: true, config: STRONG });
    const weak = { kind: "command" as const, command: "grep -q done file.txt" };
    expect(() =>
      ctx.conductor.createPlan({
        ...plan([{ key: "parser", title: "Parser", description: "Tighten the parser", acceptance: [weak] }]),
        sessionId: ctx.sessionId,
      }),
    ).toThrow(/weak acceptance/);
  });
});

describe("plan lint reports a hard result", () => {
  test("the MCP lint marks a boundary step without a negative criterion as not ok", async () => {
    const ctx = makeCtx({ attach: true, config: STRONG });
    const response = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "conductor_plan_lint",
        arguments: {
          steps: [{ key: "http", description: "Add the HTTP endpoint", acceptance: [positive] }],
        },
      },
    });
    const result = toolResultOf(response);
    const payload = decoded(
      JSON.parse(mustExist(result.content[0], "content[0]").text),
      z.array(z.object({ ok: z.boolean(), findings: z.array(z.object({ code: z.string() })) })),
    );
    expect(payload[0]?.ok).toBe(false);
    expect(payload[0]?.findings.map((entry) => entry.code)).toContain("missing_negative");
  });

  test("the MCP lint marks a complete boundary step as ok", async () => {
    const ctx = makeCtx({ attach: true, config: STRONG });
    const response = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "conductor_plan_lint",
        arguments: {
          steps: [{ key: "http", description: "Add the HTTP endpoint", acceptance: [positive, negative] }],
        },
      },
    });
    const payload = decoded(
      JSON.parse(mustExist(toolResultOf(response).content[0], "content[0]").text),
      z.array(z.object({ ok: z.boolean() })),
    );
    expect(payload[0]?.ok).toBe(true);
  });
});
