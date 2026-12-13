import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readDocument } from "#src/runtime/toolbox/source-text.ts";
import type { NewSource } from "#src/runtime/toolbox/tool-source.ts";
import { Toolbox } from "#src/runtime/toolbox/toolbox.ts";

/** Where OpenCode keeps the owner's own services. A project's are never read. */
const OPENCODE_FILES = ["config.json", "opencode.json", "opencode.jsonc"];

/**
 * The services the owner already uses in OpenCode, as copies: changing or
 * removing them there later changes nothing here.
 */
export async function openCodeSources(env: Readonly<Record<string, string | undefined>>): Promise<NewSource[]> {
  const dir = join(env["XDG_CONFIG_HOME"] || join(env["HOME"] || homedir(), ".config"), "opencode");
  const paths = OPENCODE_FILES.map((name) => join(dir, name)).filter((path) => existsSync(path));
  const documents = await Promise.all(
    paths.map(async (path): Promise<unknown> => Bun.JSONC.parse(await Bun.file(path).text())),
  );
  const sources = new Map<string, NewSource>();
  for (const source of documents.flatMap((document) => readDocument(document, env))) sources.set(source.name, source);
  return [...sources.values()];
}

/** Opens a service's own page in the owner's browser. */
function openInBrowser(url: URL): void {
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return;
  const program = process.platform === "darwin" ? "open" : "xdg-open";
  Bun.spawn([program, url.href], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

export function ownerToolbox(): Toolbox {
  return new Toolbox({ openPage: openInBrowser });
}
