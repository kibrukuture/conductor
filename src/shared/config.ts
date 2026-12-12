import { readFileSync, writeFileSync } from "node:fs";
import { DEFAULT_CONFIG } from "#src/shared/config-defaults.ts";
import type { BudgetLimits, ConductorConfig } from "#src/shared/config-types.ts";
import { asRecord, assertType, ConductorError, parseJson } from "#src/shared/core.ts";

export { DEFAULT_CONFIG } from "#src/shared/config-defaults.ts";
export type { BudgetLimits, ConductorConfig } from "#src/shared/config-types.ts";

export function t3Transport(config: ConductorConfig): "cli" | "mcp" {
  const t3 = config.runtime.t3code;
  return t3?.transport ?? (t3?.mcpUrl ? "mcp" : "cli");
}

function merge<T>(conductorConfig: T, override: unknown): T {
  if (override === undefined || override === null) return conductorConfig;
  if (Array.isArray(conductorConfig) || Array.isArray(override)) {
    assertType<T>(override);
    return override;
  }
  const conductorConfigRecord = asRecord(conductorConfig);
  const overrideRecord = asRecord(override);
  if (conductorConfigRecord && overrideRecord) {
    const out: Record<string, unknown> = { ...conductorConfigRecord };
    for (const [key, entry] of Object.entries(overrideRecord)) {
      out[key] = key in out ? merge(out[key], entry) : entry;
    }
    assertType<T>(out);
    return out;
  }
  assertType<T>(override);
  return override;
}

export function mergeConfig(conductorConfig: ConductorConfig, override: unknown): ConductorConfig {
  return merge(conductorConfig, override);
}

export function loadConfig(path?: string, env: Record<string, string | undefined> = process.env): ConductorConfig {
  let config = DEFAULT_CONFIG;
  if (path) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      throw new ConductorError("invalid_input", `config file not found: ${path}`);
    }
    config = mergeConfig(config, parseJson(raw, {}));
  }
  const envOverride: Record<string, unknown> = {};
  if (env["CONDUCTOR_RUNTIME"]) envOverride["runtime"] = { id: env["CONDUCTOR_RUNTIME"] };
  if (env["CONDUCTOR_DATABASE"]) envOverride["databasePath"] = env["CONDUCTOR_DATABASE"];
  if (env["CONDUCTOR_WORKSPACE"]) envOverride["workspaceRoot"] = env["CONDUCTOR_WORKSPACE"];
  if (env["CONDUCTOR_HTTP_PORT"]) envOverride["http"] = { port: Number(env["CONDUCTOR_HTTP_PORT"]) };
  if (env["CONDUCTOR_HTTP_TOKEN"])
    envOverride["http"] = {
      ...(asRecord(envOverride["http"]) ?? {}),
      token: env["CONDUCTOR_HTTP_TOKEN"],
    };
  if (env["CONDUCTOR_LOG_LEVEL"]) envOverride["logging"] = { level: env["CONDUCTOR_LOG_LEVEL"] };
  if (env["CONDUCTOR_ASK_THRESHOLD"])
    envOverride["classifier"] = { askThreshold: Number(env["CONDUCTOR_ASK_THRESHOLD"]) };
  if (env["CONDUCTOR_PROPOSE_THRESHOLD"])
    envOverride["classifier"] = { proposeThreshold: Number(env["CONDUCTOR_PROPOSE_THRESHOLD"]) };
  if (env["CONDUCTOR_PROMPT_BUDGET"]) envOverride["prompt"] = { tokenBudget: Number(env["CONDUCTOR_PROMPT_BUDGET"]) };
  return mergeConfig(config, envOverride);
}

/**
 * Persists a budget change so the next period inherits it. The day row is
 * recreated from config at the start of every period; updating only the row
 * would silently reset tomorrow.
 */
export function persistBudgetLimits(path: string, scope: "workspace" | "plan" | "day", limits: BudgetLimits): void {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  const parsedRecord = asRecord(parsed);
  if (!parsedRecord) throw new ConductorError("invalid_input", `${path} is not a JSON object`);
  const budgets = asRecord(parsedRecord["budgets"]) ?? {};
  const current = asRecord(budgets[scope]) ?? {};
  budgets[scope] = { ...current, ...limits };
  parsedRecord["budgets"] = budgets;
  writeFileSync(path, `${JSON.stringify(parsedRecord, null, 2)}\n`);
}
