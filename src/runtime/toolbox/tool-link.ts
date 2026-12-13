import { Client, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import { isReadingTool } from "#src/runtime/toolbox/reading-tool.ts";
import { hasSignIn, type OpenSignIn, openSignIn, savedSignIn } from "#src/runtime/toolbox/sign-in.ts";
import type { SourceStore } from "#src/runtime/toolbox/source-store.ts";
import type { Connection, ToolFact } from "#src/runtime/toolbox/tool-source.ts";
import { ConductorError, messageOf } from "#src/shared/core.ts";

const CONNECT_LIMIT_MS = 90_000;
/** A tool may wait for a slow page or a long export. */
const CALL_LIMIT_MS = 10 * 60_000;
const CLIENT_FACTS = { name: "conductor", version: "1.0.0" };

/** A part of what a tool gives back: text, or a picture. */
export const replyPartSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string() }),
]);
export type ReplyPart = z.infer<typeof replyPartSchema>;

export interface ToolReply {
  readonly parts: readonly ReplyPart[];
  readonly hasFailed: boolean;
}

/** An open connection to one service. */
export interface ToolLink {
  isOpen(): boolean;
  tools(): Promise<ToolFact[]>;
  call(tool: string, input: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<ToolReply>;
  close(): Promise<void>;
}

export class SignInNeededError extends ConductorError {
  constructor() {
    super("policy_denied", "the owner has to sign in to this service first");
  }
}

/** Connects with the keys in the keychain. A service that wants a sign-in is left for the owner. */
export async function openToolLink(store: SourceStore, source: string): Promise<ToolLink> {
  const connection = await store.connection(source);
  if (!connection) throw new ConductorError("not_found", "its address is not in the keychain of this computer");
  if (connection.kind === "program") return connect(programTransport(connection, store.workDir()));
  const provider = (await hasSignIn(store.secrets, source)) ? savedSignIn(store.secrets, source) : undefined;
  try {
    return await connect(webTransport(connection, provider));
  } catch (error) {
    throw isSignInError(error) ? new SignInNeededError() : error;
  }
}

/** The owner signs in on the service's own page; afterwards the connection is tried. */
export async function signInTo(
  store: SourceStore,
  source: string,
  openPage: (url: URL) => void,
  signal: AbortSignal,
): Promise<void> {
  const connection = await store.connection(source);
  if (connection?.kind !== "web") throw new ConductorError("invalid_input", "this service has no page to sign in on");
  const signIn = await openSignIn(store.secrets, source, openPage);
  signal.addEventListener("abort", () => signIn.close(), { once: true });
  try {
    await finishSignIn(connection, signIn);
  } finally {
    signIn.close();
  }
}

async function finishSignIn(connection: Extract<Connection, { kind: "web" }>, signIn: OpenSignIn): Promise<void> {
  const transport = webTransport(connection, signIn.provider);
  const client = new Client(CLIENT_FACTS);
  try {
    await client.connect(transport, { timeout: CONNECT_LIMIT_MS });
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
    await transport.finishAuth(await signIn.answer);
  } finally {
    await client.close();
  }
}

function isSignInError(error: unknown): boolean {
  if (error instanceof UnauthorizedError || messageOf(error).includes("the sign-in ran out")) return true;
  return error instanceof SdkHttpError && error.status === 401;
}

function webTransport(
  { url, headers }: Extract<Connection, { kind: "web" }>,
  provider: OpenSignIn["provider"] | undefined,
): StreamableHTTPClientTransport {
  return new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
    ...(provider ? { authProvider: provider } : {}),
  });
}

function programTransport(
  { command, env }: Extract<Connection, { kind: "program" }>,
  workDir: string,
): StdioClientTransport {
  const [program = "", ...args] = command;
  return new StdioClientTransport({
    command: program,
    args,
    env: { ...getDefaultEnvironment(), ...env },
    cwd: workDir,
    stderr: "ignore",
  });
}

async function connect(transport: StreamableHTTPClientTransport | StdioClientTransport): Promise<ToolLink> {
  const client = new Client(CLIENT_FACTS);
  let isOpen = true;
  client.onclose = () => {
    isOpen = false;
  };
  try {
    await client.connect(transport, { timeout: CONNECT_LIMIT_MS });
  } catch (error) {
    await client.close();
    throw error;
  }
  return {
    isOpen: () => isOpen,
    async tools() {
      const { tools } = await client.listTools(undefined, { timeout: CONNECT_LIMIT_MS });
      return tools.map(({ name, description = "", inputSchema, annotations }) => ({
        name,
        description,
        inputSchema: z.record(z.string(), z.json()).parse(inputSchema),
        isReading: isReadingTool({ name, isReadOnly: annotations?.readOnlyHint }),
      }));
    },
    async call(tool, input, signal) {
      const reply = await client.callTool({ name: tool, arguments: { ...input } }, { timeout: CALL_LIMIT_MS, signal });
      const parts = reply.content.map((content): ReplyPart => {
        const part = replyPartSchema.safeParse(content);
        return part.success ? part.data : { type: "text", text: JSON.stringify(content) };
      });
      const { structuredContent } = reply;
      if (parts.length === 0 && structuredContent !== undefined) {
        parts.push({ type: "text", text: JSON.stringify(structuredContent) });
      }
      return { parts, hasFailed: reply.isError === true };
    },
    async close() {
      isOpen = false;
      await client.close();
    },
  };
}
