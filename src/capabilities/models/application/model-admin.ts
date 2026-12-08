import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import {
  closestModels,
  type ModelCatalogEntry,
  type ModelCatalogSource,
  writeJsonAtomic,
} from "#src/capabilities/models/model-catalog.ts";
import { type ModelRole, type ModelSpecInput, parseModelSpec } from "#src/capabilities/models/routing.ts";
import { audit } from "#src/engine/domain.ts";
import { decodeModelHealthRows } from "#src/engine/row-decoders.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { ConductorError, isRecord } from "#src/shared/core.ts";

export interface ModelRolesView {
  plan: ModelSpecInput[];
  execute: ModelSpecInput[];
  review: ModelSpecInput[];
}

export interface ModelHealthView {
  model: string;
  failures: number;
  cooldown_until: number | null;
}

export interface ModelCatalogView {
  roles: ModelRolesView;
  health: ModelHealthView[];
}

export interface LiveModelView {
  available: boolean;
  source: string;
  models: ModelCatalogEntry[];
  error?: string;
}

export interface ModelCatalogWithLiveView extends ModelCatalogView {
  runtimeModel: string | null;
  live: LiveModelView;
}

export interface ModelValidationView {
  valid: boolean;
  id: string;
  label: string;
  context?: number | undefined;
  variants: string[];
  reason: string | null;
  closest: string[];
}

/** The engine state a model administration call reads and writes. */
export interface ModelAdminHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly configPath?: string;
  readonly modelCatalogSource?: ModelCatalogSource;
  readonly now: number;
  requireDestructiveToken(
    token: string | undefined,
    kinds: string[],
    request: { planId?: string | null; stepId?: string | null; sessionId?: string | null; payload: unknown },
  ): unknown;
}

export function modelCatalog(host: ModelAdminHost): ModelCatalogView {
  return {
    roles: host.config.models.roles,
    health: decodeModelHealthRows(host.db.query("SELECT * FROM model_health ORDER BY model").all()),
  };
}

/** Changes routing for this process. The CLI persists it to conductor.json. */
export function setRoleModels(
  host: ModelAdminHost,
  role: "plan" | "execute" | "review",
  models: ModelSpecInput[],
): void {
  host.config.models.roles[role] = models;
}

/**
 * The configured catalog plus the live runtime catalog when a source exists.
 * `live` is additive: existing callers still read `roles` and `health`.
 */
export async function modelCatalogWithLive(host: ModelAdminHost): Promise<{
  roles: { plan: ModelSpecInput[]; execute: ModelSpecInput[]; review: ModelSpecInput[] };
  health: { model: string; failures: number; cooldown_until: number | null }[];
  runtimeModel: string | null;
  live: { available: boolean; source: string; models: ModelCatalogEntry[]; error?: string };
}> {
  const base = modelCatalog(host);
  const runtimeModel = host.config.runtime.t3code?.model ?? null;
  if (!host.modelCatalogSource) {
    return {
      ...base,
      runtimeModel,
      live: { available: false, source: "none", models: [], error: "no model catalog source configured" },
    };
  }
  try {
    const models = await host.modelCatalogSource.list();
    return {
      ...base,
      runtimeModel,
      live: { available: models.length > 0, source: host.modelCatalogSource.name, models },
    };
  } catch (error) {
    return {
      ...base,
      runtimeModel,
      live: {
        available: false,
        source: host.modelCatalogSource.name,
        models: [],
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

async function liveModels(host: ModelAdminHost): Promise<ModelCatalogEntry[] | null> {
  if (!host.modelCatalogSource) return null;
  try {
    return await host.modelCatalogSource.list();
  } catch {
    return null;
  }
}

/** Checks one reference against the live catalog, including its variant. */
export async function validateModel(
  host: ModelAdminHost,
  model: string,
  variant?: string,
): Promise<ModelValidationView> {
  const spec = parseModelSpec(variant ? { model, variant } : model);
  const models = await liveModels(host);
  if (!models) {
    return {
      valid: false,
      id: spec.model,
      label: spec.model,
      variants: [],
      reason: "model catalog unavailable",
      closest: [],
    };
  }
  const entry = models.find((candidate) => candidate.id === spec.model || candidate.model === spec.model);
  if (!entry) {
    return {
      valid: false,
      id: spec.model,
      label: spec.model,
      variants: [],
      reason: `unknown model: ${spec.model}`,
      closest: closestModels(spec.model, models),
    };
  }
  if (spec.variant && !entry.variants.includes(spec.variant)) {
    return {
      valid: false,
      id: entry.id,
      label: entry.label,
      context: entry.context,
      variants: entry.variants,
      reason: `variant ${spec.variant} is not offered by ${entry.label}`,
      closest: [],
    };
  }
  return {
    valid: true,
    id: entry.id,
    label: entry.label,
    context: entry.context,
    variants: entry.variants,
    reason: null,
    closest: [],
  };
}

/**
 * Validates and persists a model change. With no configPath it only mutates
 * this process, which keeps the original in-memory tool behaviour.
 */
export async function setModels(
  host: ModelAdminHost,
  input: {
    role?: ModelRole | undefined;
    models?: ModelSpecInput[] | undefined;
    runtimeModel?: string | undefined;
    allowSubq?: boolean | undefined;
    actor?: string | undefined;
    approvalToken?: string | undefined;
  },
): Promise<ModelCatalogWithLiveView> {
  const role = input.role;
  const models = input.models;
  if (role && !["plan", "execute", "review"].includes(role)) {
    throw new ConductorError("invalid_input", `unknown role: ${role}`);
  }
  if (role && (!models || models.length === 0)) {
    throw new ConductorError("invalid_input", "models must be a non-empty array");
  }
  if (!role && !input.runtimeModel) {
    throw new ConductorError(
      "invalid_input",
      models ? "role is required when models is set" : "pass role/models or runtimeModel",
    );
  }
  const requested = [...(models ?? []), ...(input.runtimeModel ? [input.runtimeModel] : [])];
  for (const candidate of requested) {
    const spec = parseModelSpec(candidate);
    if (!input.allowSubq && /subq|savant/i.test(spec.model)) {
      throw new ConductorError("policy_denied", `SubQ is not allowed without allowSubq: ${spec.model}`);
    }
  }

  if (host.configPath) {
    for (const candidate of requested) {
      const spec = parseModelSpec(candidate);
      const check = await validateModel(host, spec.model, spec.variant);
      if (!check.valid) {
        throw new ConductorError("invalid_input", check.reason ?? `invalid model: ${spec.model}`, check);
      }
    }
    host.requireDestructiveToken(input.approvalToken, ["destructive_action"], {
      payload: {
        tool: "conductor_models_set",
        role: role ?? null,
        models: models ?? null,
        runtimeModel: input.runtimeModel ?? null,
      },
    });

    const parsed: unknown = JSON.parse(readFileSync(host.configPath, "utf8"));
    const before: Record<string, unknown> = isRecord(parsed) ? parsed : {};
    const next = structuredClone(before);
    const nextModels = isRecord(next["models"]) ? next["models"] : {};
    const nextRuntime = isRecord(next["runtime"]) ? next["runtime"] : {};
    const nextT3 = isRecord(nextRuntime["t3code"]) ? nextRuntime["t3code"] : {};
    if (role && models) {
      const roles = isRecord(nextModels["roles"]) ? nextModels["roles"] : {};
      next["models"] = { ...nextModels, roles: { ...roles, [role]: models } };
    }
    if (input.runtimeModel) {
      next["runtime"] = { ...nextRuntime, t3code: { ...nextT3, model: input.runtimeModel } };
    }
    writeJsonAtomic(host.configPath, next);
    if (role && models) host.config.models.roles[role] = models;
    if (input.runtimeModel && host.config.runtime.t3code) {
      host.config.runtime.t3code.model = input.runtimeModel;
    }
    audit(host.db, host.now, input.actor ?? "mcp", "models.changed", "config", host.configPath, before, next);
    return modelCatalogWithLive(host);
  }

  if (role && models) setRoleModels(host, role, models);
  if (input.runtimeModel && host.config.runtime.t3code) {
    host.config.runtime.t3code.model = input.runtimeModel;
  }
  return modelCatalogWithLive(host);
}
