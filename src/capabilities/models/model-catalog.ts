import { closeSync, existsSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { ConductorConfig } from "#src/shared/config.ts";
import { asRecord, ConductorError, recordList, textList, unknownList } from "#src/shared/core.ts";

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
  const entries: ModelCatalogEntry[] = [];
  for (const provider of recordList(asRecord(payload)?.["providers"])) {
    for (const model of recordList(provider["models"])) {
      const id = model["id"];
      if (typeof id !== "string" || id.length === 0) continue;
      const split = splitModelId(id);
      const options = unknownList(model["options"]);
      const variant = options.find((option) => asRecord(option)?.["id"] === "variant");
      const variantList = asRecord(variant)?.["values"];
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
 * Reads `opencode models` and enriches it from models.dev.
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

/** The models the configured OpenCode program offers. */
export function createModelCatalog(config: ConductorConfig): ModelCatalogSource | undefined {
  const opencode = config.runtime.opencode;
  return opencode ? new OpencodeCatalogSource({ bin: opencode.bin }) : undefined;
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
