import type { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { decodeModelHealthRow } from "#src/engine/row-decoders.ts";
import { ConductorError, isOneOf, isRecord } from "#src/shared/core.ts";

export type ModelRole = "plan" | "execute" | "review";

/**
 * A model reference with its granular settings. `variant` is OpenCode's
 * `#variant` (reasoning effort and friends); T3 receives it in
 * modelSelection.options. `provider` and `instanceId` are T3 identifiers.
 */
export interface ModelSpec {
  model: string;
  provider?: string;
  instanceId?: string;
  variant?: string;
}

export type ModelSpecInput = string | ModelSpec;

export interface ModelCatalog {
  roles: Record<ModelRole, ModelSpecInput[]>;
}

export interface ModelHealth {
  isDown(model: string, now: number): boolean;
}

export interface ModelResolution {
  model: string | null;
  spec: ModelSpec | null;
  role: ModelRole;
  skippedModels: string[];
}

export interface TokenUsage {
  input?: number;
  output?: number;
  inputTokens?: number;
  outputTokens?: number;
  [key: string]: unknown;
}

export type ModelPrices = Record<string, { inputPerMTok: number; outputPerMTok: number }>;

/** Accepts both {input, output} and {inputTokens, outputTokens}, and defaults to 0. */
export function readUsage(usage: TokenUsage | null | undefined): { input: number; output: number } {
  const toNumber = (candidate: unknown): number =>
    typeof candidate === "number" && Number.isFinite(candidate) ? candidate : 0;
  return {
    input: toNumber(usage?.input ?? usage?.inputTokens),
    output: toNumber(usage?.output ?? usage?.outputTokens),
  };
}

export function modelCost(model: string, usage: TokenUsage | null | undefined, prices: ModelPrices): number {
  const price = prices[model];
  if (!price) return 0;
  const { input, output } = readUsage(usage);
  return (input / 1_000_000) * price.inputPerMTok + (output / 1_000_000) * price.outputPerMTok;
}

/** A nominal-cost comparator input: what one turn of this model typically costs. */
export function estimatedCost(model: string, prices: ModelPrices): number {
  const price = prices[model];
  if (!price) return Number.POSITIVE_INFINITY;
  return (price.inputPerMTok + price.outputPerMTok) / 1_000;
}

/** "provider/model#high" or an object. Provider may contain slashes, variant never. */
export function parseModelSpec(input: ModelSpecInput): ModelSpec {
  if (typeof input !== "string") return input;
  const hash = input.indexOf("#");
  if (hash < 0) return { model: input };
  const model = input.slice(0, hash);
  const variant = input.slice(hash + 1);
  return { model, ...(variant ? { variant } : {}) };
}

export function formatModelSpec(spec: ModelSpec): string {
  return spec.variant ? `${spec.model}#${spec.variant}` : spec.model;
}

/** Research, design and approach steps think; everything else executes. */
export function inferRole(step: { key: string; title: string }): ModelRole {
  return /plan|research|design|approach/i.test(`${step.key} ${step.title}`) ? "plan" : "execute";
}

export function resolveModel(
  catalog: ModelCatalog,
  role: ModelRole,
  health: ModelHealth,
  now: number,
  requestedSpec?: ModelSpecInput,
  options: { rank?: ((a: ModelSpec, b: ModelSpec) => number) | undefined } = {},
): ModelResolution {
  const skippedModels: string[] = [];
  const noteSkipped = (model: string) => {
    if (!skippedModels.includes(model)) skippedModels.push(model);
  };
  if (requestedSpec) {
    const spec = parseModelSpec(requestedSpec);
    if (!health.isDown(spec.model, now)) return { model: spec.model, spec, role, skippedModels };
    noteSkipped(spec.model);
  }
  const healthySpecs: ModelSpec[] = [];
  for (const candidate of catalog.roles[role] ?? []) {
    const spec = parseModelSpec(candidate);
    if (health.isDown(spec.model, now)) noteSkipped(spec.model);
    else healthySpecs.push(spec);
  }
  if (options.rank) healthySpecs.sort(options.rank);
  const spec = healthySpecs[0] ?? null;
  return { model: spec?.model ?? null, spec, role, skippedModels };
}

/** Persists a role's model list into a conductor.json, leaving other keys alone. */
export function writeRoleModels(configPath: string, role: ModelRole, models: ModelSpecInput[]): void {
  let config: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (!isRecord(raw)) throw new ConductorError("invalid_input", `${configPath} is not an object`);
    config = raw;
  } catch (error) {
    throw new ConductorError(
      "invalid_input",
      `cannot read ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const modelsConfig = isRecord(config["models"]) ? config["models"] : {};
  const roles = isRecord(modelsConfig["roles"]) ? modelsConfig["roles"] : {};
  config["models"] = { ...modelsConfig, roles: { ...roles, [role]: models } };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

/** Reads the persisted cooldowns from `model_health`. */
export class SqliteModelHealth implements ModelHealth {
  private db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  isDown(model: string, now: number): boolean {
    const raw = this.db.query("SELECT * FROM model_health WHERE model = ?").get(model);
    if (raw === null) return false;
    const healthRow = decodeModelHealthRow(raw);
    return healthRow.cooldown_until !== null && healthRow.cooldown_until > now;
  }
}

/** One level more reasoning effort, or null when there is nothing to raise. */
export const EFFORT_LEVELS = ["low", "medium", "high", "max"] as const;

export function nextEffort(current: string | null | undefined): string | null {
  if (!current) return null;
  if (!isOneOf(current, EFFORT_LEVELS)) return null;
  const index = EFFORT_LEVELS.indexOf(current);
  if (index < 0 || index >= EFFORT_LEVELS.length - 1) return null;
  return EFFORT_LEVELS[index + 1] ?? null;
}

/** The model role a delegate kind runs under. */
export function kindRole(kind: "explore" | "review" | "implement" | "test"): "plan" | "execute" | "review" {
  if (kind === "explore") return "plan";
  if (kind === "review") return "review";
  return "execute";
}
