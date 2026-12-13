import { basename } from "node:path";
import { z } from "zod";
import type { Connection, NewSource } from "#src/runtime/toolbox/tool-source.ts";
import { ConductorError } from "#src/shared/core.ts";

const textMapSchema = z.record(z.string(), z.string());

/** One service as the different programs write it down: Claude, Cursor, VS Code, OpenCode and others. */
const entrySchema = z.object({
  command: z.union([z.string(), z.array(z.string())]).optional(),
  args: z.array(z.string()).optional(),
  env: textMapSchema.optional(),
  environment: textMapSchema.optional(),
  url: z.string().optional(),
  serverUrl: z.string().optional(),
  httpUrl: z.string().optional(),
  headers: textMapSchema.optional(),
  disabled: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
type Entry = z.infer<typeof entrySchema>;

const documentSchema = z.record(z.string(), z.json());

const RUNNERS: ReadonlySet<string> = new Set(["npx", "bunx", "uvx", "pipx", "pnpm", "dlx", "node", "bun", "python3"]);
const HELP_TEXT = "Paste an address, a command or the JSON from the service's page";

type Env = Readonly<Record<string, string | undefined>>;

/** Reads whatever a service's page tells people to copy. */
export function readSourceText(text: string, env: Env): NewSource[] {
  const trimmed = text.trim();
  if (!trimmed) throw new ConductorError("invalid_input", HELP_TEXT);
  if (/^["{]/.test(trimmed)) return readJson(trimmed.startsWith("{") ? trimmed : `{${trimmed}}`, env);
  return [readCommandLine(splitWords(trimmed), env)];
}

function readJson(text: string, env: Env): NewSource[] {
  let content: unknown;
  try {
    content = Bun.JSONC.parse(text);
  } catch {
    throw new ConductorError("invalid_input", "That JSON is not complete. Copy it from the first { to the last }");
  }
  const sources = readDocument(content, env);
  if (sources.length === 0) throw new ConductorError("invalid_input", `No tools are in there. ${HELP_TEXT}`);
  return sources;
}

/** The services in a settings file of another program, or in a piece of one. */
export function readDocument(content: unknown, env: Env): NewSource[] {
  const document = documentSchema.safeParse(content);
  if (!document.success) return [];
  for (const key of ["mcpServers", "servers", "mcp"]) {
    if (document.data[key] !== undefined)
      return readDocument(document.data[key], env).concat(siblings(content, key, env));
  }
  const single = entrySchema.safeParse(content);
  if (single.success && isEntry(single.data)) {
    const connection = connectionOf(single.data, env);
    return [{ name: nameOf(connection), connection }];
  }
  return siblings(content, "", env);
}

function siblings(content: unknown, skippedKey: string, env: Env): NewSource[] {
  const document = documentSchema.safeParse(content);
  if (!document.success) return [];
  return Object.entries(document.data).flatMap(([key, value]) => {
    const entry = entrySchema.safeParse(value);
    if (key === skippedKey || !entry.success || !isEntry(entry.data)) return [];
    if (entry.data.disabled || entry.data.enabled === false) return [];
    return [{ name: safeSourceName(key), connection: connectionOf(entry.data, env) }];
  });
}

function isEntry(entry: Entry): boolean {
  const hasCommand = entry.command !== undefined && entry.command.length > 0;
  return hasCommand || Boolean(entry.url || entry.serverUrl || entry.httpUrl);
}

function connectionOf(entry: Entry, env: Env): Connection {
  const url = entry.url ?? entry.serverUrl ?? entry.httpUrl;
  if (url) return webConnection(filled(url, env), filledMap(entry.headers, env));
  const words = typeof entry.command === "string" ? [entry.command] : (entry.command ?? []);
  return {
    kind: "program",
    command: [...words, ...(entry.args ?? [])].map((word) => filled(word, env)),
    env: filledMap(entry.env ?? entry.environment, env),
  };
}

function filledMap(texts: Readonly<Record<string, string>> | undefined, env: Env): Record<string, string> {
  return Object.fromEntries(Object.entries(texts ?? {}).map(([key, text]) => [key, filled(text, env)]));
}

/** `${NAME}` and `{env:NAME}` stand for a value the owner keeps in their environment. */
function filled(text: string, env: Env): string {
  return text.replace(/\$\{(?:env:)?(\w+)\}|\{env:(\w+)\}/g, (_match, first?: string, second?: string) => {
    const key = first ?? second ?? "";
    const secret = env[key];
    if (secret === undefined) throw new ConductorError("invalid_input", `${key} is not set. Write its value in there`);
    return secret;
  });
}

function webConnection(url: string, headers: Record<string, string>): Connection {
  const address = URL.canParse(url) ? new URL(url) : null;
  const isLocal = address !== null && ["localhost", "127.0.0.1", "[::1]"].includes(address.hostname);
  if (!address || !(address.protocol === "https:" || (isLocal && address.protocol === "http:"))) {
    throw new ConductorError("invalid_input", "The address must start with https://");
  }
  return { kind: "web", url: address.href, headers };
}

/** `claude mcp add slack https://…`, `npx -y @playwright/mcp`, `https://…` or `slack https://…`. */
function readCommandLine(words: readonly string[], env: Env): NewSource {
  const addOffset = words.findIndex((word, index) => word === "add" && words[index - 1] === "mcp");
  const envPairs: (readonly [string, string])[] = [];
  const headerPairs: (readonly [string, string])[] = [];
  const rest = [...words.slice(addOffset + 1)];
  const kept: string[] = [];
  const isAdd = addOffset >= 0;
  for (let word = rest.shift(); word !== undefined; word = rest.shift()) {
    if (word === "--") {
      kept.push(...rest.splice(0));
    } else if (isAdd && ["-t", "--transport", "-s", "--scope", "--url"].includes(word)) {
      const setting = rest.shift() ?? "";
      if (word === "--url") kept.push(setting);
    } else if (isAdd && ["-e", "--env"].includes(word)) {
      envPairs.push(...pairOf(rest.shift() ?? "", "="));
    } else if (isAdd && ["-H", "--header"].includes(word)) {
      headerPairs.push(...pairOf(rest.shift() ?? "", ":"));
    } else if (kept.length === 0 && /^[A-Z][A-Z0-9_]*=/.test(word)) {
      envPairs.push(...pairOf(word, "="));
    } else kept.push(word);
  }
  const urlOffset = kept.findIndex((word) => /^https?:\/\//.test(word));
  const isUrl = urlOffset === 0 || (urlOffset === 1 && kept.length === 2);
  const hasName = isUrl ? urlOffset === 1 : isAdd;
  const names = hasName ? kept.splice(0, 1) : [];
  const entry = isUrl
    ? { url: kept[0], headers: Object.fromEntries(headerPairs) }
    : { command: kept, env: Object.fromEntries(envPairs) };
  if (!isEntry(entry)) throw new ConductorError("invalid_input", HELP_TEXT);
  const connection = connectionOf(entry, env);
  return { name: names[0] ? safeSourceName(names[0]) : nameOf(connection), connection };
}

/** The name and what belongs to it, or nothing when the text is not such a pair. */
function pairOf(text: string, separator: string): (readonly [string, string])[] {
  const offset = text.indexOf(separator);
  return offset <= 0 ? [] : [[text.slice(0, offset).trim(), text.slice(offset + 1).trim()]];
}

/** Words as a shell reads them, so a quoted value stays whole. */
function splitWords(text: string): string[] {
  const pattern = /(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g;
  return (text.replace(/\\\n/g, " ").match(pattern) ?? []).map((word) =>
    word.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'|\\(.)/g, (_match, double?: string, single?: string, letter?: string) =>
      double !== undefined ? double.replace(/\\(.)/g, "$1") : (single ?? letter ?? ""),
    ),
  );
}

export function safeSourceName(text: string): string {
  const name = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return name || "tools";
}

function nameOf(connection: Connection): string {
  if (connection.kind === "web") {
    const parts = new URL(connection.url).hostname.split(".").filter((part) => !["mcp", "www", "api"].includes(part));
    return safeSourceName(parts.length > 1 ? (parts.at(-2) ?? "") : (parts[0] ?? ""));
  }
  const word = connection.command.find((part) => !part.startsWith("-") && !RUNNERS.has(basename(part))) ?? "";
  const [scope = "", packageName = ""] = word.startsWith("@") ? word.slice(1).split("/") : ["", placeOf(connection)];
  const ownName = packageName
    .replace(/@[^@]*$/, "")
    .replace(/\.\w+$/, "")
    .replace(/(?:^|-)(?:mcp|server)(?=-|$)/g, "");
  return safeSourceName(ownName || scope);
}

/** What the owner recognizes a service by. Never a key: only the host or the program. */
export function placeOf(connection: Connection): string {
  if (connection.kind === "web") return new URL(connection.url).host;
  const word = connection.command.find((part) => !part.startsWith("-") && !RUNNERS.has(basename(part)));
  if (word?.startsWith("@")) return word;
  // Many programs are an `index.js` in a folder that has the name.
  const parts = (word ?? connection.command[0] ?? "").split("/").filter(Boolean);
  return parts.findLast((part) => !/^(?:dist|build|src|bin|out|lib|(?:index|main|server)\.\w+)$/.test(part)) ?? "";
}
