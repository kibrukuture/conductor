import { readFileSync } from "node:fs";
import { z } from "zod";
import { writeJsonAtomic } from "#src/capabilities/models/index.ts";
import { GO_PROVIDER_ID, GO_URL, ModelHost } from "#src/runtime/program/model-gate.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import type { OpenCodeProvider, OpenCodeSettings } from "#src/shared/config-types.ts";
import { asRecord, ConductorError, ulid } from "#src/shared/core.ts";

/** Switching between the models of the owner's services. */

const modelListSchema = z.object({ data: z.array(z.object({ id: z.string() })) });
const replySchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }) })),
});
const goListSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      limit: z.object({ context: z.number(), output: z.number().nullish() }).optional(),
      modalities: z.object({ input: z.array(z.string()) }).optional(),
      capabilities: z.object({ tools: z.object({ supported: z.boolean() }).optional() }).optional(),
    }),
  ),
});
const failureSchema = z.object({ error: z.object({ message: z.string() }) });
const LIST_MS = 10_000;
const REQUEST_MS = 60_000;
/** Some models may write as much as they can read; room for the conversation has to stay. */
const OUTPUT_LIMIT = 128_000;

/** 64 by 64 pixels of plain red: a model that sees pictures can name the colour. */
const RED_IMAGE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAb0lEQVR4nO3PAQkAAAyEwO9feoshgnABdLep8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3IPanc8OLDQitxAAAAAElFTkSuQmCC";

export interface ModelOption {
  /** The name in the settings, `provider/model`. */
  readonly model: string;
  readonly provider: OpenCodeProvider;
  readonly isCurrent: boolean;
}

/** Every model the owner can pick: those of the services in use, and OpenCode Go's. */
export async function listModelOptions({ model, provider, otherProviders }: OpenCodeSettings): Promise<ModelOption[]> {
  const ownProviders = [provider, ...(otherProviders ?? [])].filter(({ id }) => id !== GO_PROVIDER_ID);
  const lists = await Promise.allSettled([...ownProviders.map(listOwnModels), listGoModels()]);
  const options = lists.flatMap((list) => (list.status === "fulfilled" ? list.value : []));
  const failure = lists.find((list) => list.status === "rejected");
  if (options.length === 0 && failure) {
    const failureReason: unknown = failure.reason;
    throw failureReason;
  }
  return options.map((option) =>
    option.model === model ? { model, provider, isCurrent: true } : { ...option, isCurrent: false },
  );
}

type PlainOption = Omit<ModelOption, "isCurrent">;

async function listOwnModels(provider: OpenCodeProvider): Promise<PlainOption[]> {
  const { data } = modelListSchema.parse(await readList(`${provider.baseUrl}/models`));
  // Whether one reads pictures is known after it was tried.
  return data.map(({ id }) => ({ model: `${provider.id}/${id}`, provider: { ...provider, images: false } }));
}

/** OpenCode keeps its free models for its own program, so they are not offered. */
async function listGoModels(): Promise<PlainOption[]> {
  const { data } = goListSchema.parse(await readList(`${GO_URL}/v1/models`));
  return data.flatMap(({ id, type, limit, modalities, capabilities }) => {
    const outputLimit = Math.min(limit?.output ?? 0, OUTPUT_LIMIT);
    const isForWork = type === "chat" && capabilities?.tools?.supported === true && outputLimit > 0;
    if (!isForWork || id.endsWith("-free")) return [];
    const provider = {
      id: GO_PROVIDER_ID,
      baseUrl: GO_URL,
      contextLimit: limit?.context ?? outputLimit,
      outputLimit,
      images: modalities?.input.some((name) => name.startsWith("image")) ?? false,
    };
    return [{ model: `${GO_PROVIDER_ID}/${id}`, provider }];
  });
}

async function readList(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(LIST_MS) });
  if (!response.ok) throw new ConductorError("internal", `the model service answered ${response.status}`);
  return response.json();
}

/**
 * Tries the model before using it: one that does not answer is refused, so a
 * wrong pick never stops the work. It also finds out whether it sees pictures.
 */
export async function chooseModel(
  config: ConductorConfig,
  configPath: string,
  { model, provider: pickedProvider }: ModelOption,
): Promise<{ readonly isImageModel: boolean }> {
  const settings = config.runtime.opencode;
  if (!settings) throw new ConductorError("invalid_input", "no agent is configured");
  const name = model.slice(pickedProvider.id.length + 1);
  await askModel(pickedProvider, name, "Reply with the one word: ready");
  // OpenCode Go says what its models read; another service has to show it.
  const isImageModel =
    pickedProvider.id === GO_PROVIDER_ID ? pickedProvider.images === true : await canReadPicture(pickedProvider, name);
  const provider = { ...pickedProvider, images: isImageModel };
  const usedProviders = [settings.provider, ...(settings.otherProviders ?? [])];
  const otherProviders = usedProviders.filter(
    ({ id }, index) => id !== provider.id && usedProviders.findIndex((entry) => entry.id === id) === index,
  );
  const nextSettings = { ...settings, model, provider, otherProviders };
  const savedConfig = asRecord(JSON.parse(readFileSync(configPath, "utf8"))) ?? {};
  const runtime = { ...asRecord(savedConfig["runtime"]), id: "opencode", opencode: nextSettings };
  writeJsonAtomic(configPath, { ...savedConfig, runtime });
  config.runtime.opencode = nextSettings;
  return { isImageModel };
}

function canReadPicture(provider: OpenCodeProvider, name: string): Promise<boolean> {
  const image = { type: "image_url", image_url: { url: RED_IMAGE } };
  const questionContent = [{ type: "text", text: "Which colour fills this picture? One word." }, image];
  return askModel(provider, name, questionContent).then(
    (reply) => /\bred\b/i.test(reply),
    () => false,
  );
}

type MessageContent = string | readonly Record<string, unknown>[];

async function askModel(provider: OpenCodeProvider, model: string, content: MessageContent): Promise<string> {
  const modelHost = new ModelHost();
  try {
    const target = modelHost.targetFor(provider, `try_${ulid()}`);
    const response = await fetch(`${target.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${target.apiKey}` },
      body: JSON.stringify({ model, max_tokens: 400, messages: [{ role: "user", content }] }),
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (!response.ok) {
      const failure = failureSchema.safeParse(await response.json().catch(() => null));
      const reasonText = failure.success ? failure.data.error.message : `${model} does not answer (${response.status})`;
      throw new ConductorError("invalid_input", reasonText);
    }
    return replySchema.parse(await response.json()).choices[0]?.message.content ?? "";
  } finally {
    modelHost.close();
  }
}
