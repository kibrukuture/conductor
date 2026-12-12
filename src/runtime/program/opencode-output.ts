import { z } from "zod";
import { parseJson } from "#src/shared/core.ts";

/** The lines of `opencode run --format json` that Conductor reads. Others are passed over. */
const textLineSchema = z.object({
  type: z.literal("text"),
  part: z.object({ messageID: z.string(), text: z.string() }),
});

const errorLineSchema = z.object({
  type: z.literal("error"),
  error: z.object({
    type: z.string().optional(),
    name: z.string().optional(),
    message: z.string().optional(),
    data: z.object({ message: z.string().optional() }).optional(),
  }),
});

const lineSchema = z.discriminatedUnion("type", [textLineSchema, errorLineSchema]);

export interface OpenCodeOutput {
  /** The agent's last message in full: the planner parses this exact text. */
  readonly reply: string;
  readonly error: string | null;
}

export function readOpenCodeOutput(output: string): OpenCodeOutput {
  let messageId = "";
  let reply = "";
  let error: string | null = null;
  for (const text of output.split("\n")) {
    if (!text.startsWith("{")) continue;
    const line = lineSchema.safeParse(parseJson(text));
    if (!line.success) continue;
    const entry = line.data;
    if (entry.type === "text") {
      reply = entry.part.messageID === messageId ? `${reply}\n${entry.part.text}` : entry.part.text;
      messageId = entry.part.messageID;
      // The provider answered again after an error, so the turn went on.
      error = null;
    } else {
      const { type, name, message, data } = entry.error;
      error = [type ?? name, message ?? data?.message].filter(Boolean).join(": ") || "unnamed error";
    }
  }
  return { reply, error };
}
