import { readFileSync, writeFileSync } from "node:fs";
import type { ConductorConfig } from "#src/shared/config-types.ts";
import { asRecord, ConductorError, parseJson } from "#src/shared/core.ts";
import { FIXED_BEHAVIOUR } from "#src/shared/fixed-behaviour.ts";
import { type BudgetLimits, type OwnerSettings, ownerSettingsSchema } from "#src/shared/owner-settings.ts";

export type { BudgetLimits, ConductorConfig } from "#src/shared/config-types.ts";

/** The owner's settings, complete. A wrong kind, and a name that does not exist, are refused by name. */
export function readOwnerSettings(input: unknown): OwnerSettings {
  const parsed = ownerSettingsSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((issue) => {
    const place = issue.path.map(String);
    if (issue.code !== "unrecognized_keys") return `${place.join(".")}: ${issue.message}`;
    return issue.keys.map((key) => `there is no setting ${[...place, key].join(".")}`).join("; ");
  });
  throw new ConductorError("invalid_input", `the settings are not valid: ${issues.join("; ")}`);
}

export const DEFAULT_CONFIG: ConductorConfig = { ...readOwnerSettings({}), ...FIXED_BEHAVIOUR };

function readSettingsFile(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ConductorError("invalid_input", `config file not found: ${path}`);
  }
  const settings = asRecord(parseJson(text));
  if (!settings) throw new ConductorError("invalid_input", `config file is not a JSON object: ${path}`);
  return settings;
}

/** Conductor's fixed behaviour with the owner's settings file, then the owner's environment, on top. */
export function loadConfig(path?: string, env: Record<string, string | undefined> = process.env): ConductorConfig {
  const settings = path ? readSettingsFile(path) : {};
  if (env["CONDUCTOR_DATABASE"]) settings["databasePath"] = env["CONDUCTOR_DATABASE"];
  if (env["CONDUCTOR_WORKSPACE"]) settings["workspaceRoot"] = env["CONDUCTOR_WORKSPACE"];
  if (env["CONDUCTOR_HTTP_PORT"]) {
    settings["http"] = { ...asRecord(settings["http"]), port: Number(env["CONDUCTOR_HTTP_PORT"]) };
  }
  if (env["CONDUCTOR_HTTP_TOKEN"]) {
    settings["http"] = { ...asRecord(settings["http"]), token: env["CONDUCTOR_HTTP_TOKEN"] };
  }
  if (env["CONDUCTOR_LOG_LEVEL"]) {
    settings["logging"] = { ...asRecord(settings["logging"]), level: env["CONDUCTOR_LOG_LEVEL"] };
  }
  return { ...readOwnerSettings(settings), ...FIXED_BEHAVIOUR };
}

/**
 * Persists a budget change so the next period inherits it. The day row is
 * recreated from config at the start of every period; updating only the row
 * would silently reset tomorrow.
 */
export function persistBudgetLimits(path: string, scope: "workspace" | "plan" | "day", limits: BudgetLimits): void {
  const settings = readSettingsFile(path);
  const budgets = asRecord(settings["budgets"]) ?? {};
  const current = asRecord(budgets[scope]) ?? {};
  budgets[scope] = { ...current, ...limits };
  settings["budgets"] = budgets;
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
}
