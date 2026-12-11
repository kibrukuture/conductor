import { closeSync, existsSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { McpHttpClient } from "#src/app/mcp-http.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { ConductorError, isRecord, textList, unknownList } from "#src/shared/core.ts";

/** One model as the live runtime advertises it. */
export interface ModelCatalogEntry {
  /** Provider prefix, for example `opencode-go`. */
  provider: string;
  /** Full reference the runtime accepts, for example `opencode-go/deepseek-v4.1-flash`. */
  id: string;
  /** The same reference without the provider prefix. */
  model: string;
  /** Human label, for example `DeepSeek V4.1 Flash 1017`. */
  label: string;
  /** Context window in tokens when the catalog reports it. */
  context?: number | undefined;
  /** Reasoning variants the model offers, for example `low`, `high`, `max`. */
  variants: string[];
}

export interface ModelCatalogSource {
  readonly name: string;
  list(): Promise<ModelCatalogEntry[]>;
}

/** A fixed catalog, used by tests and by callers that already know the list. */
export class StaticModelCatalog implements ModelCatalogSource {
  readonly name = "static";

  private readonly entries: ModelCatalogEntry[];

  constructor(entries: ModelCatalogEntry[]) {
    this.entries = entries;
  }

  list(): Promise<ModelCatalogEntry[]> {
    return Promise.resolve([...this.entries]);
  }
}

/** Splits `provider/model` at the first slash. Providers may contain slashes, variants may not. */
export function splitModelId(id: string): { provider: string; model: string } {
  const slash = id.indexOf("/");
  if (slash < 0) return { provider: "", model: id };
  return { provider: id.slice(0, slash), model: id.slice(slash + 1) };
}

/**
 * Normalises the `orchestrator_capabilities` payload into catalog entries.
 * Unknown shapes are ignored rather than guessed.
 */
export function catalogFromCapabilities(payload: unknown): ModelCatalogEntry[] {
  const root = isRecord(payload) ? payload : {};
  const providers = Array.isArray(root["providers"]) ? root["providers"] : [];
  const entries: ModelCatalogEntry[] = [];
  for (const rawProvider of providers) {
    if (!isRecord(rawProvider) || !Array.isArray(rawProvider["models"])) continue;
    for (const rawModel of rawProvider["models"]) {
      if (!isRecord(rawModel)) continue;
      const id = rawModel["id"];
      if (typeof id !== "string" || id.length === 0) continue;
      const model = rawModel;
      const split = splitModelId(id);
      const options = unknownList(model["options"]);
      const variant = options.find((option) => isRecord(option) && option["id"] === "variant");
      const variantList = isRecord(variant) ? variant["values"] : undefined;
      const variants = textList(variantList).filter((value) => value !== "t3:default");
      entries.push({
        provider: split.provider,
        id,
        model: split.model,
        label: typeof model["label"] === "string" && model["label"].length > 0 ? model["label"] : id,
        variants,
      });
    }
  }
  return entries;
}

/** Best-effort close matches for an unknown model, so the error is actionable. */
export function closestModels(query: string, entries: ModelCatalogEntry[], limit = 5): string[] {
  const needle = query.toLowerCase();
  const tokens = needle.split(/[/#.:-]+/).filter((token) => token.length > 1);
  return entries
    .map((entry) => {
      const id = entry.id.toLowerCase();
      let score = 0;
      if (id === needle) score = 100;
      else if (id.startsWith(needle) || needle.startsWith(id)) score = 60;
      else if (id.includes(needle) || needle.includes(id)) score = 40;
      else score = tokens.filter((token) => id.includes(token)).length * 5;
      return { id: entry.id, score };
    })
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((candidate) => candidate.id);
}

/**
 * Reads the live T3 catalog through the T3 MCP server. The MCP endpoint needs a
 * short-lived read token, minted by the local `t3` CLI so no secret is stored.
 */
export class T3CatalogSource implements ModelCatalogSource {
  readonly name = "t3";

  private readonly options: { bin: string; mcpUrl: string };

  constructor(options: { bin: string; mcpUrl: string }) {
    this.options = options;
  }

  async list(): Promise<ModelCatalogEntry[]> {
    const token = this.mintToken();
    if (!token) throw new ConductorError("internal", "could not mint a T3 read token");
    const client = new McpHttpClient({
      url: this.options.mcpUrl,
      bearerToken: token,
      clientName: "conductor-model-catalog",
    });
    const payload = await client.callTool("orchestrator_capabilities", {});
    return catalogFromCapabilities(payload);
  }

  private mintToken(): string | null {
    const spawn = Bun.spawnSync(
      [
        this.options.bin,
        "auth",
        "session",
        "issue",
        "--ttl",
        "5m",
        "--token-only",
        "--scope",
        "orchestration:read",
        "--log-level",
        "none",
      ],
      { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
    );
    if (spawn.exitCode !== 0) return null;
    const token = spawn.stdout.toString().trim();
    return token.length > 0 ? token : null;
  }
}

type ModelsDevModel = {
  name?: string | undefined;
  limit?: { context?: number | undefined } | undefined;
  reasoning_options?: { type?: string | undefined; values?: string[] | undefined }[] | undefined;
};
type ModelsDev = Record<string, { models?: Record<string, ModelsDevModel> | undefined }>;

const modelsDevSchema = z.record(
  z.string(),
  z.object({
    models: z
      .record(
        z.string(),
        z.object({
          name: z.string().optional(),
          limit: z.object({ context: z.number().optional() }).optional(),
          reasoning_options: z
            .array(z.object({ type: z.string().optional(), values: z.array(z.string()).optional() }))
            .optional(),
        }),
      )
      .optional(),
  }),
);

function decodeModelsDev(input: unknown): ModelsDev | null {
  const parsed = modelsDevSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

/**
 * Reads `opencode models` and enriches it from models.dev. On a machine where
 * T3 is the panel and OpenCode is the engine, this is the live catalog.
 */
export class OpencodeCatalogSource implements ModelCatalogSource {
  readonly name = "opencode";
  private cached?: { at: number; entries: ModelCatalogEntry[] };

  private readonly options: { bin?: string; metadataUrl?: string; ttlMs?: number };

  constructor(options: { bin?: string; metadataUrl?: string; ttlMs?: number } = {}) {
    this.options = options;
  }

  async list(): Promise<ModelCatalogEntry[]> {
    const ttlMs = this.options.ttlMs ?? 60_000;
    if (this.cached && Date.now() - this.cached.at < ttlMs) return this.cached.entries;
    const spawn = Bun.spawnSync([this.bin(), "models"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    if (spawn.exitCode !== 0) throw new ConductorError("internal", "opencode models failed");
    const ids = spawn.stdout
      .toString()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes("/") && !line.startsWith("#"));
    const metadata = await this.loadMetadata();
    const entries = ids.map((id) => {
      const split = splitModelId(id);
      const source = metadata?.[split.provider]?.models?.[split.model];
      return {
        provider: split.provider,
        id,
        model: split.model,
        label: typeof source?.name === "string" ? source.name : id,
        context: typeof source?.limit?.context === "number" ? source.limit.context : undefined,
        variants: variantsOf(source),
      };
    });
    this.cached = { at: Date.now(), entries };
    return entries;
  }

  private bin(): string {
    if (this.options.bin) return this.options.bin;
    const local = join(process.env["HOME"] ?? "", ".opencode", "bin", "opencode");
    return existsSync(local) ? local : "opencode";
  }

  private async loadMetadata(): Promise<ModelsDev | null> {
    try {
      const response = await fetch(this.options.metadataUrl ?? "https://models.dev/api.json", {
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) return null;
      return decodeModelsDev(await response.json());
    } catch {
      return null;
    }
  }
}

function variantsOf(model: ModelsDevModel | undefined): string[] {
  const options = model?.reasoning_options ?? [];
  const effort = options.find((option) => option.type === "effort");
  if (effort?.values?.length) return effort.values;
  const toggle = options.find((option) => option.type === "toggle");
  return toggle ? ["low", "high"] : [];
}

/** Tries each source in order and returns the first non-empty catalog. */
export class FallbackCatalogSource implements ModelCatalogSource {
  readonly name = "fallback";

  private readonly sources: ModelCatalogSource[];

  constructor(sources: ModelCatalogSource[]) {
    this.sources = sources;
  }

  async list(): Promise<ModelCatalogEntry[]> {
    const errors: string[] = [];
    for (const source of this.sources) {
      try {
        const models = await source.list();
        if (models.length > 0) return models;
        errors.push(`${source.name}: empty`);
      } catch (error) {
        errors.push(`${source.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new ConductorError("internal", `no model catalog available (${errors.join("; ")})`);
  }
}

/**
 * Picks the best live catalog. A configured T3 MCP URL is tried first, then the
 * OpenCode CLI, which is the engine T3 drives here.
 */
export function createModelCatalog(config: ConductorConfig): ModelCatalogSource | undefined {
  const t3 = config.runtime.t3code;
  if (config.runtime.id !== "t3code" || !t3) return undefined;
  const opencode = new OpencodeCatalogSource();
  if (!t3.mcpUrl) return opencode;
  return new FallbackCatalogSource([new T3CatalogSource({ bin: t3.bin ?? "t3", mcpUrl: t3.mcpUrl }), opencode]);
}

/** Writes JSON to `path` atomically: temp file in the same directory, fsync, rename. */
export function writeJsonAtomic(path: string, document: unknown): string {
  const content = `${JSON.stringify(document, null, 2)}\n`;
  const temporaryPath = join(dirname(path), `.${process.pid}.${Date.now()}.models.tmp`);
  const descriptor = openSync(temporaryPath, "w", 0o600);
  try {
    writeSync(descriptor, content);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporaryPath, path);
  return content;
}
