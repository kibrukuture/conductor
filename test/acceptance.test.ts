import { beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { lintAcceptance } from "#src/agent/acceptance.ts";
import { type CliContext, runCli } from "#src/app/cli.ts";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { Conductor } from "#src/engine/service.ts";
import { recordOf } from "#src/runtime/payloads.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { listIn, recordsOf, textIn, toolResultOf } from "#test/checked-reads.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

describe("acceptance linter", () => {
  test("no criteria warns", () => {
    expect(mustExist(lintAcceptance([]).findings[0], "lintAcceptance([]).findings[0]").code).toBe("no_criteria");
    expect(lintAcceptance(undefined).level).toBe("warn");
  });

  test("a grep-only command is weak", () => {
    const result = lintAcceptance([{ kind: "command", command: "grep -q done file.txt" }]);
    expect(result.level).toBe("warn");
    expect(result.findings[0]).toMatchObject({ code: "weak_command", index: 0 });
  });

  test("grep plus a real runner is fine", () => {
    const result = lintAcceptance([{ kind: "command", command: "bun test && grep -q ok out.txt" }]);
    expect(result.level).toBe("ok");
  });

  test("a plain command with the default exit check is fine", () => {
    expect(lintAcceptance([{ kind: "command", command: "bunx tsc --noEmit" }]).level).toBe("ok");
  });

  test("a file check with no assertion is weak, one with contains is fine", () => {
    expect(
      mustExist(
        lintAcceptance([{ kind: "file", path: "a.txt" }]).findings[0],
        "lintAcceptance([{ kind:  file , path:  a.txt  }]).",
      ).code,
    ).toBe("weak_file");
    expect(lintAcceptance([{ kind: "file", path: "a.txt", contains: "x" }]).level).toBe("ok");
    expect(lintAcceptance([{ kind: "file", path: "a.txt", exists: false }]).level).toBe("ok");
  });

  test("a clean plan lints ok", () => {
    const result = lintAcceptance([
      { kind: "command", command: "bun test" },
      { kind: "file", path: "out.json", sha256: "abc" },
    ]);
    expect(result).toEqual({ level: "ok", findings: [] });
  });
});

describe("strong acceptance policy", () => {
  let ctx: TestCtx;
  beforeEach(() => {
    ctx = makeCtx({ attach: true });
  });

  const weak = [
    { key: "s1", title: "t", description: "d", acceptance: [{ kind: "command" as const, command: "grep -q x y" }] },
  ];

  test("default policy allows weak criteria", () => {
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "p", goal: "g", steps: weak });
    expect(plan.id).toBeTruthy();
  });

  test("strict policy rejects weak and missing criteria", () => {
    const strict = new Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.runtime,
      ownerId: "daemon-a",
      workspaceRoot: ctx.root,
      config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, requireStrongAcceptance: true } },
    });
    expect(() => strict.createPlan({ sessionId: ctx.sessionId, title: "p", goal: "g", steps: weak })).toThrow(
      /weak acceptance/,
    );
    expect(() =>
      strict.createPlan({
        sessionId: ctx.sessionId,
        title: "p",
        goal: "g",
        steps: [{ key: "s1", title: "t", description: "d", acceptance: [] }],
      }),
    ).toThrow(/weak acceptance/);
    expect(() =>
      strict.createPlan({
        sessionId: ctx.sessionId,
        title: "p",
        goal: "g",
        steps: [{ key: "s1", title: "t", description: "d", acceptance: [{ kind: "command", command: "bun test" }] }],
      }),
    ).not.toThrow();
  });
});

describe("lint surfaces", () => {
  test("the MCP tool returns findings per step", async () => {
    const ctx = makeCtx();
    const response = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "conductor_plan_lint",
        arguments: {
          steps: [
            { key: "a", acceptance: [{ kind: "command", command: "grep -q x y" }] },
            { key: "b", acceptance: [{ kind: "command", command: "bun test" }] },
          ],
        },
      },
    });
    const result = toolResultOf(response?.result);
    const parsed = recordsOf(JSON.parse(mustExist(result.content[0], "result.content[0]").text));
    const first = mustExist(parsed[0], "first report");
    expect(textIn(first, "level")).toBe("warn");
    expect(textIn(recordOf(listIn(first, "findings")[0]), "code")).toBe("weak_command");
    expect(textIn(mustExist(parsed[1], "second report"), "level")).toBe("ok");
  });

  test("the CLI lints a proposal file", async () => {
    const ctx = makeCtx();
    const path = join(ctx.root, "proposal.md");
    writeFileSync(
      path,
      `\`\`\`json\n${JSON.stringify({
        title: "t",
        goal: "g",
        steps: [{ key: "a", title: "a", description: "d", acceptance: [{ kind: "file", path: "x" }] }],
      })}\n\`\`\``,
    );
    const output: string[] = [];
    const cli: CliContext = {
      conductor: ctx.conductor,
      config: DEFAULT_CONFIG,
      db: ctx.db,
      out: (text) => output.push(text),
      err: (text) => output.push(text),
    };
    expect(await runCli(["plan", "lint", "--file", path], cli)).toBe(0);
    expect(
      textIn(recordOf(listIn(mustExist(recordsOf(JSON.parse(output.join("\n")))[0], "report"), "findings")[0]), "code"),
    ).toBe("weak_file");
  });
});
