import { z } from "zod";

/** How a service with tools is reached: a program on this machine, or an address. */
export const connectionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("program"),
    command: z.array(z.string()).min(1),
    env: z.record(z.string(), z.string()),
  }),
  z.object({ kind: z.literal("web"), url: z.url(), headers: z.record(z.string(), z.string()) }),
]);
export type Connection = z.infer<typeof connectionSchema>;

/** A service as the owner gave it, not connected yet. */
export interface NewSource {
  readonly name: string;
  readonly connection: Connection;
}

export const toolFactSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.json()),
  /** It only looks; nothing is sent, changed or bought. */
  isReading: z.boolean(),
});
export type ToolFact = z.infer<typeof toolFactSchema>;

/**
 * What Conductor remembers about a service. How to connect is not in here: an
 * address or a command can hold a key, so all of it lies in the keychain.
 */
export const sourceRecordSchema = z.object({
  name: z.string(),
  /** The host or the program, for the owner to recognize it. */
  place: z.string(),
  isOn: z.boolean(),
  state: z.enum(["ready", "sign-in", "failed"]),
  detail: z.string(),
  /** The owner said yes to everything of this service. */
  isFree: z.boolean(),
  /** Tools the owner said yes to for good. */
  freeTools: z.array(z.string()),
});
export type SourceRecord = z.infer<typeof sourceRecordSchema>;

/** A tool is called by its service and its own name. */
export function toolId(source: string, tool: string): string {
  return `${source}.${tool}`;
}

/** Without what the name of the service already says: `slack.slack_send_message` sends a message. */
export function toolTitle(source: string, tool: string): string {
  const words = tool.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[\s_-]+/);
  const sourceWords = new Set(source.split("-"));
  const ownWords = words.filter((word) => !sourceWords.has(word.toLowerCase()));
  return (ownWords.length > 0 ? ownWords : words).join(" ").toLowerCase();
}

export function sourceTitle(source: string): string {
  const text = source.replaceAll("-", " ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}
