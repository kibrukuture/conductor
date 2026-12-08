import { isRecord } from "#src/shared/core.ts";
import { decode } from "#src/shared/schema.ts";
import { z } from "zod";

export interface T3ThreadPayload {
  readonly threadId?: string | undefined;
  readonly id?: string | undefined;
  readonly title?: string | undefined;
  readonly status?: string | undefined;
  readonly pendingRequestCount?: number | undefined;
  readonly updatedAt?: string | undefined;
  readonly projectId?: string | undefined;
  readonly latestRunId?: string | undefined;
  readonly activeRunId?: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly messages?: readonly { readonly role?: string | undefined; readonly text?: string | undefined }[] | undefined;
}

const t3ThreadSchema = z.object({
  threadId: z.string().optional(),
  id: z.string().optional(),
  title: z.string().optional(),
  status: z.string().optional(),
  pendingRequestCount: z.number().optional(),
  updatedAt: z.string().optional(),
  projectId: z.string().optional(),
  latestRunId: z.string().optional(),
  activeRunId: z.string().nullable().optional(),
  worktreePath: z.string().nullable().optional(),
  messages: z.array(z.object({ role: z.string().optional(), text: z.string().optional() })).optional(),
});

export function decodeT3Thread(input: unknown): T3ThreadPayload | null {
  const parsed = decode(t3ThreadSchema, input);
  return parsed.ok ? parsed.value : null;
}

export function decodeT3ThreadList(input: unknown): T3ThreadPayload[] | null {
  if (Array.isArray(input)) return input.map((entry) => decodeT3Thread(entry)).filter((entry) => entry !== null);
  if (typeof input === "object" && input !== null && "threads" in input) {
    const threads = input.threads;
    if (!Array.isArray(threads)) return null;
    return threads.map((entry) => decodeT3Thread(entry)).filter((entry) => entry !== null);
  }
  return null;
}



const openCodeSessionSchema = z.object({
  id: z.string().optional(),
  sessionID: z.string().optional(),
  title: z.string().optional(),
  status: z.string().optional(),
  directory: z.string().optional(),
  updatedAt: z.string().optional(),
});

export type OpenCodeSessionPayload = z.infer<typeof openCodeSessionSchema>;

export function decodeOpenCodeSession(input: unknown): OpenCodeSessionPayload | null {
  const parsed = decode(openCodeSessionSchema, input);
  return parsed.ok ? parsed.value : null;
}

export function decodeOpenCodeSessionList(input: unknown): OpenCodeSessionPayload[] {
  if (Array.isArray(input)) return input.map(decodeOpenCodeSession).filter((entry) => entry !== null);
  const body = recordOf(input);
  const list = body["data"] ?? body["eventChunk"];
  return Array.isArray(list) ? list.map(decodeOpenCodeSession).filter((entry) => entry !== null) : [];
}

export function decodeOpenCodeRun(input: unknown): { id?: string | undefined; messageID?: string | undefined } {
  const parsed = decode(z.object({ id: z.string().optional(), messageID: z.string().optional() }), input);
  return parsed.ok ? parsed.value : {};
}

/** A T3 thread reply, either bare or wrapped in `thread`. */
export function decodeT3ThreadReply(input: unknown): T3ThreadPayload | null {
  const body = recordOf(input);
  return decodeT3Thread(body["thread"] ?? input);
}

export function decodeT3ThreadReplyList(input: unknown): T3ThreadPayload[] {
  if (Array.isArray(input)) return decodeT3ThreadList(input) ?? [];
  const body = recordOf(input);
  return decodeT3ThreadList(body["threads"] ?? []) ?? [];
}

const t3MessageSchema = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
  runId: z.string().optional(),
  status: z.string().optional(),
});

export type T3MessagePayload = z.infer<typeof t3MessageSchema>;

export function decodeT3Messages(input: unknown): T3MessagePayload[] {
  const body = recordOf(input);
  const parsed = decode(z.array(t3MessageSchema), body["items"] ?? []);
  return parsed.ok ? parsed.value : [];
}

export interface T3PollPayload {
  readonly thread?: T3ThreadPayload | undefined;
  readonly recentRuns: readonly { readonly runId?: string | undefined; readonly status?: string | undefined }[];
}

export function decodeT3Poll(input: unknown): T3PollPayload {
  const body = recordOf(input);
  const runs = decode(
    z.array(z.object({ runId: z.string().optional(), status: z.string().optional() })),
    body["recentRuns"] ?? [],
  );
  return {
    ...(body["thread"] === undefined ? {} : { thread: decodeT3Thread(body["thread"]) ?? undefined }),
    recentRuns: runs.ok ? runs.value : [],
  };
}

export interface T3RefPayload {
  readonly threadId?: string | undefined;
  readonly runId?: string | undefined;
}

export function decodeT3Ref(input: unknown): T3RefPayload {
  const parsed = decode(z.object({ threadId: z.string().optional(), runId: z.string().optional() }), input);
  return parsed.ok ? parsed.value : {};
}

/** A numeric JSON field, or undefined when it is not a number. */

function recordOf(input: unknown): Record<string, unknown> {
  return isRecord(input) ? input : {};
}
