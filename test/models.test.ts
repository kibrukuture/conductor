import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { type CliContext, runCli } from "#src/app/cli.ts";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { jsonRecord, listIn, messageOf, numberIn, recordIn, rejectionOf, toolResultOf } from "#test/checked-reads.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

function cliFor(configPath: string): { cli: CliContext; output: string[] } {
  const ctx = makeCtx(configPath ? { configPath } : {});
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
    const catalog = jsonRecord(output.join("\n"));
    expect(recordIn(catalog, "roles")).toEqual({ plan: [], execute: [], review: [] });
    expect(Array.isArray(catalog["health"])).toBe(true);
  });

  test("conductor models set writes the role into Conductor's config and keeps other keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-models-"));
    const path = join(dir, "conductor.json");
    writeFileSync(
      path,
      JSON.stringify({
        http: { port: 9999 },
        models: { prices: { "deepseek/a": { inputPerMTok: 1, outputPerMTok: 2 } } },
      }),
    );
    const { cli, output } = cliFor(path);
    const code = await runCli(["models", "set", "execute", "deepseek/a", "deepseek/b"], cli);
    expect(code).toBe(0);
    const written = jsonRecord(readFileSync(path, "utf8"));
    const models = recordIn(written, "models");
    expect(listIn(recordIn(models, "roles"), "execute")).toEqual(["deepseek/a", "deepseek/b"]);
    expect(models["prices"]).toEqual({ "deepseek/a": { inputPerMTok: 1, outputPerMTok: 2 } });
    expect(numberIn(recordIn(written, "http"), "port")).toBe(9999);
    expect(listIn(recordIn(jsonRecord(output.join("\n")), "updated"), "execute")).toEqual(["deepseek/a", "deepseek/b"]);
  });

  test("conductor models set without a config file fails", async () => {
    const { cli } = cliFor("");
    const failure = await rejectionOf(runCli(["models", "set", "plan", "x"], cli));
    expect(messageOf(failure).length).toBeGreaterThan(0);
  });

  test("the MCP tools read and change the running catalog", async () => {
    const ctx = makeCtx();
    const set = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "conductor_models_set", arguments: { role: "plan", models: ["frontier/a"] } },
    });
    const result = toolResultOf(set?.result);
    expect(result.isError).toBe(false);
    expect(
      listIn(recordIn(jsonRecord(mustExist(result.content[0], "result.content[0]").text), "roles"), "plan"),
    ).toEqual(["frontier/a"]);

    const get = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "conductor_models_get", arguments: {} },
    });
    expect(
      listIn(
        recordIn(jsonRecord(mustExist(toolResultOf(get?.result).content[0], "get.content[0]").text), "roles"),
        "plan",
      ),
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
    const result = toolResultOf(response?.result);
    expect(result.isError).toBe(false);
    expect(JSON.parse(mustExist(result.content[0], "result.content[0]").text)).toMatchObject({
      switched: true,
      variant: "high",
    });
    expect(ctx.runtime.modelSwitches).toEqual([{ sessionId: "rt-1", model: "subq/subq-savant-1.4", variant: "high" }]);
    const audit = checkedRows(
      z.object({ action: z.string() }),
      ctx.db.query("SELECT action FROM audit_log WHERE action = 'session.model_switched'").all(),
    );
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
    expect(toolResultOf(response?.result).isError).toBe(true);
  });
});
