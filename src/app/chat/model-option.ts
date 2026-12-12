import { readFileSync } from "node:fs";
import { z } from "zod";
import { writeJsonAtomic } from "#src/capabilities/models/index.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import type { OpenCodeSettings } from "#src/shared/config-types.ts";
import { asRecord, ConductorError } from "#src/shared/core.ts";

/** Switching between the models the owner's one model service offers. */

const modelListSchema = z.object({ data: z.array(z.object({ id: z.string() })) });
const replySchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }) })),
});
const REQUEST_MS = 60_000;

/** 64 by 64 pixels of plain red: a model that sees pictures can name the colour. */
const RED_IMAGE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAb0lEQVR4nO3PAQkAAAyEwO9feoshgnABdLep8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3IPanc8OLDQitxAAAAAElFTkSuQmCC";

export interface ModelOption {
  /** The name in the settings, `provider/model`. */
  readonly model: string;
  readonly isCurrent: boolean;
}

export async function listModelOptions(settings: OpenCodeSettings): Promise<ModelOption[]> {
  const { provider, model } = settings;
  const response = await fetch(`${provider.baseUrl}/models`, { signal: AbortSignal.timeout(REQUEST_MS) });
  if (!response.ok) throw new ConductorError("internal", `the model service answered ${response.status}`);
  const { data } = modelListSchema.parse(await response.json());
  return data.map(({ id }) => ({ model: `${provider.id}/${id}`, isCurrent: `${provider.id}/${id}` === model }));
}

/**
 * Tries the model before using it: one that does not answer is refused, so a
 * wrong pick never stops the work. It also finds out whether it sees pictures.
 */
export async function chooseModel(
  config: ConductorConfig,
  configPath: string,
  model: string,
): Promise<{ readonly isImageModel: boolean }> {
  const settings = config.runtime.opencode;
  if (!settings) throw new ConductorError("invalid_input", "no agent is configured");
  const name = model.slice(settings.provider.id.length + 1);
  await askModel(settings, name, "Reply with the one word: ready");
  const image = { type: "image_url", image_url: { url: RED_IMAGE } };
  const questionContent = [{ type: "text", text: "Which colour fills this picture? One word." }, image];
  const isImageModel = await askModel(settings, name, questionContent).then(
    (reply) => /\bred\b/i.test(reply),
    () => false,
  );
  const provider = { ...settings.provider, images: isImageModel };
  const savedConfig = asRecord(JSON.parse(readFileSync(configPath, "utf8"))) ?? {};
  const runtime = { ...asRecord(savedConfig["runtime"]), id: "opencode", opencode: { ...settings, model, provider } };
  writeJsonAtomic(configPath, { ...savedConfig, runtime });
  config.runtime.opencode = { ...settings, model, provider };
  return { isImageModel };
}

type MessageContent = string | readonly Record<string, unknown>[];

async function askModel({ provider }: OpenCodeSettings, model: string, content: MessageContent): Promise<string> {
  const response = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 400, messages: [{ role: "user", content }] }),
    signal: AbortSignal.timeout(REQUEST_MS),
  });
  if (!response.ok) throw new ConductorError("invalid_input", `${model} does not answer (${response.status})`);
  return replySchema.parse(await response.json()).choices[0]?.message.content ?? "";
}
