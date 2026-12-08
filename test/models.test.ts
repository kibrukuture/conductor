import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliContext, runCli } from "#src/app/cli.ts";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

function cliFor(_cwdConfig: string): { cli: CliContext; output: string[] } {
  const ctx = makeCtx();
  const output: string[] = [];
  return {
    output,
    cli: {
      conductor: ctx.conductor,
      config: DEFAULT_CONFIG,
      db: ctx.db,
      out: (text) => output.push(text),
      err: (text) => output.push(text),
    },
  };
}

describe("model selection surfaces", () => {
  test("conductor models prints the roles and health", async () => {
    const { cli, output } = cliFor("");
    expect(await runCli(["models"], cli)).toBe(0);
    const catalog = JSON.parse(output.join("\n"));
    expect(catalog.roles).toEqual({ plan: [], execute: [], review: [] });
    expect(Array.isArray(catalog.health)).toBe(true);
  });

  test("conductor models set writes the role into a conductor.json and keeps other keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-models-"));
    const path = join(dir, "conductor.json");
    writeFileSync(path, JSON.stringify({ http: { port: 9999 }, models: { cooldownMs: 1234 } }));
    const { cli, output } = cliFor(path);
    const code = await runCli(["models", "set", "execute", "deepseek/a", "deepseek/b", "--config", path], cli);
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(path, "utf8"));
    expect(written.models.roles.execute).toEqual(["deepseek/a", "deepseek/b"]);
    expect(written.models.cooldownMs).toBe(1234);
    expect(written.http.port).toBe(9999);
    expect(JSON.parse(output.join("\n")).updated.execute).toEqual(["deepseek/a", "deepseek/b"]);
  });

  test("conductor models set without a config file fails", async () => {
    const { cli } = cliFor("");
    await expect(
      runCli(["models", "set", "plan", "x", "--config", "/nonexistent/conductor.json"], cli),
    ).rejects.toThrow();
  });

  test("the MCP tools read and change the running catalog", async () => {
    const ctx = makeCtx();
    const set = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "conductor_models_set", arguments: { role: "plan", models: ["frontier/a"] } },
    });
    const result = (set?.result ?? {}) as { content: { text: string }[]; isError: boolean };
    expect(result.isError).toBe(false);
    expect(JSON.parse(mustExist(result.content[0], "result.content[0]").text).roles.plan).toEqual(["frontier/a"]);

    const get = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "conductor_models_get", arguments: {} },
    });
    expect(
      JSON.parse(
        mustExist(
          ((get?.result ?? {}) as { content: { text: string }[] }).content[0],
          "((get?.result ?? {}) as { content: { text: string",
        ).text,
      ).roles.plan,
    ).toEqual(["frontier/a"]);
  });

  test("the agent can switch its own session model through MCP", async () => {
    const ctx = makeCtx();
    const response = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "conductor_model_switch",
        arguments: { sessionId: ctx.sessionId, model: "subq/subq-savant-1.4", variant: "high" },
      },
    });
    const result = (response?.result ?? {}) as { content: { text: string }[]; isError: boolean };
    expect(result.isError).toBe(false);
    expect(JSON.parse(mustExist(result.content[0], "result.content[0]").text)).toMatchObject({
      switched: true,
      variant: "high",
    });
    expect(ctx.runtime.modelSwitches).toEqual([{ sessionId: "rt-1", model: "subq/subq-savant-1.4", variant: "high" }]);
    const audit = ctx.db.query("SELECT action FROM audit_log WHERE action = 'session.model_switched'").all() as {
      action: string;
    }[];
    expect(audit.length).toBe(1);
  });

  test("the MCP setter rejects an unknown role", async () => {
    const ctx = makeCtx();
    const response = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "conductor_models_set", arguments: { role: "nope", models: ["x"] } },
    });
    expect(((response?.result ?? {}) as { isError: boolean }).isError).toBe(true);
  });
});
