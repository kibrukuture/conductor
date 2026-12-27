import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { handleMcpMessage, type JsonRpcResponse } from "#src/app/mcp.ts";
import type { ModelCatalogEntry, ModelCatalogSource } from "#src/capabilities/models/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { recordOf } from "#src/runtime/payloads.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { decoded, messageOf, rejectionOf, toolResultOf } from "#test/checked-reads.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

function fixedCatalog(entries: ModelCatalogEntry[]): ModelCatalogSource {
  return { name: "static", list: () => Promise.resolve(entries) };
}

const MODEL = "opencode-go/deepseek-v4.1-flash#high";

const catalog = fixedCatalog([
  {
    provider: "opencode-go",
    id: "opencode-go/deepseek-v4.1-flash",
    model: "deepseek-v4.1-flash",
    label: "DeepSeek V4.1 Flash 1017",
    context: 1_000_000,
    variants: ["low", "high", "max"],
  },
  {
    provider: "openrouter",
    id: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    model: "deepseek/deepseek-v4.1-flash-1017",
    label: "DeepSeek V4.1 Flash 1017",
    context: 1_048_576,
    variants: ["none", "low", "high", "max"],
  },
]);

function setup(): { conductor: Conductor; path: string; sessionId: string } {
  const ctx = makeCtx({ attach: true });
  const path = join(mkdtempSync(join(tmpdir(), "conductor-models-")), "conductor.json");
  const config = {
    ...DEFAULT_CONFIG,
    runtime: {
      id: "opencode" as const,
      opencode: {
        bin: "opencode",
        model: MODEL,
        provider: { id: "opencode-go", baseUrl: "http://127.0.0.1:9/v1", contextLimit: 1000, outputLimit: 100 },
      },
    },
    models: {
      ...DEFAULT_CONFIG.models,
      roles: { plan: [MODEL], execute: [MODEL], review: [MODEL] },
    },
  };
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  const conductor = new Conductor({
    db: ctx.db,
    clock: ctx.clock,
    runtime: ctx.runtime,
    workspaceRoot: ctx.root,
    config,
    configPath: path,
    modelCatalog: catalog,
  });
  return { conductor, path, sessionId: ctx.sessionId };
}

function token(conductor: Conductor, sessionId: string): string {
  return conductor.issueApprovalToken({
    kind: "destructive_action",
    sessionId,
    payload: { tool: "conductor_models_set" },
  }).token;
}

function body(response: JsonRpcResponse | null): Record<string, unknown> {
  const text = toolResultOf(response?.result).content[0]?.text ?? "{}";
  return recordOf(JSON.parse(text));
}

function call(conductor: Conductor, id: number, name: string, args: Record<string, unknown>) {
  return handleMcpMessage(conductor, {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

describe("model config MCP", () => {
  test("validates a model and its offered variants against the live catalog", async () => {
    const { conductor } = setup();
    const ok = await conductor.validateModel("opencode-go/deepseek-v4.1-flash", "high");
    expect(ok.valid).toBe(true);
    expect(ok.label).toBe("DeepSeek V4.1 Flash 1017");
    expect(ok.context).toBe(1_000_000);
    expect(ok.variants).toEqual(["low", "high", "max"]);

    const badVariant = await conductor.validateModel("opencode-go/deepseek-v4.1-flash", "ultra");
    expect(badVariant.valid).toBe(false);
    expect(badVariant.reason).toContain("variant");

    const unknown = await conductor.validateModel("opencode-go/not-a-model");
    expect(unknown.valid).toBe(false);
    expect(unknown.closest.length).toBeGreaterThan(0);
  });

  test("a valid set persists, preserves unrelated keys and audits the change", async () => {
    const { conductor, path, sessionId } = setup();
    await conductor.setModels({
      role: "plan",
      models: [MODEL],
      approvalToken: token(conductor, sessionId),
      actor: "tester",
    });
    const written = decoded(
      JSON.parse(readFileSync(path, "utf8")),
      z.object({
        models: z.object({
          roles: z.object({ plan: z.array(z.string()), execute: z.array(z.string()) }),
        }),
        runtime: z.object({ opencode: z.object({ model: z.string() }) }),
        http: z.object({ port: z.number() }),
      }),
    );
    expect(written.models.roles.plan).toEqual([MODEL]);
    expect(written.models.roles.execute).toEqual([MODEL]);
    expect(written.runtime.opencode.model).toBe(MODEL);
    expect(written.http.port).toBe(DEFAULT_CONFIG.http.port);
    const audit = checkedRows(
      z.object({ action: z.string() }),
      conductor.db.query("SELECT action FROM audit_log WHERE action = 'models.changed'").all(),
    );
    expect(audit.length).toBe(1);
  });

  test("an invalid set leaves the file byte-identical", async () => {
    const { conductor, path, sessionId } = setup();
    const before = readFileSync(path, "utf8");
    const failure = await rejectionOf(
      conductor.setModels({
        role: "execute",
        models: ["opencode-go/not-a-model"],
        approvalToken: token(conductor, sessionId),
      }),
    );
    expect(messageOf(failure)).toMatch(/unknown model/);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("an unoffered variant is refused", async () => {
    const { conductor, path, sessionId } = setup();
    const before = readFileSync(path, "utf8");
    const failure = await rejectionOf(
      conductor.setModels({
        role: "review",
        models: ["opencode-go/deepseek-v4.1-flash#ultra"],
        approvalToken: token(conductor, sessionId),
      }),
    );
    expect(messageOf(failure)).toMatch(/variant/);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("a SubQ model is refused", async () => {
    const { conductor, sessionId } = setup();
    const failure = await rejectionOf(
      conductor.setModels({
        role: "plan",
        models: ["subq/subq-savant-1.4#high"],
        approvalToken: token(conductor, sessionId),
      }),
    );
    expect(messageOf(failure)).toMatch(/SubQ/);
  });

  test("a repeated set is idempotent", async () => {
    const { conductor, path, sessionId } = setup();
    await conductor.setModels({
      role: "plan",
      models: [MODEL],
      approvalToken: token(conductor, sessionId),
    });
    const once = readFileSync(path, "utf8");
    await conductor.setModels({
      role: "plan",
      models: [MODEL],
      approvalToken: token(conductor, sessionId),
    });
    expect(readFileSync(path, "utf8")).toBe(once);
  });

  test("the MCP tools expose validate, catalog, get and set", async () => {
    const { conductor, path, sessionId } = setup();

    const validate = body(
      await call(conductor, 1, "conductor_models_validate", {
        model: "opencode-go/deepseek-v4.1-flash",
        variant: "high",
      }),
    );
    expect(validate["valid"]).toBe(true);
    expect(validate["label"]).toBe("DeepSeek V4.1 Flash 1017");
    expect(validate["variants"]).toEqual(["low", "high", "max"]);

    const catalogBody = body(await call(conductor, 2, "conductor_models_catalog", {}));
    const live = decoded(
      catalogBody["live"],
      z.object({ available: z.boolean(), models: z.array(z.object({ label: z.string() })) }),
    );
    expect(live.available).toBe(true);
    expect(live.models.some((model) => model.label === "DeepSeek V4.1 Flash 1017")).toBe(true);

    const get = body(await call(conductor, 3, "conductor_models_get", {}));
    expect(get["runtimeModel"]).toBe(MODEL);

    const set = await call(conductor, 4, "conductor_models_set", {
      role: "execute",
      models: [MODEL],
      approvalToken: token(conductor, sessionId),
    });
    const setResult = toolResultOf(set?.result);
    expect(setResult?.isError).toBe(false);
    const written = decoded(
      JSON.parse(readFileSync(path, "utf8")),
      z.object({ models: z.object({ roles: z.object({ execute: z.array(z.string()) }) }) }),
    );
    expect(written.models.roles.execute).toEqual([MODEL]);
  });
});
