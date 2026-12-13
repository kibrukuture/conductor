import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SecretStore, SourceStore } from "#src/runtime/toolbox/source-store.ts";
import { SignInNeededError, type ToolLink, type ToolReply } from "#src/runtime/toolbox/tool-link.ts";
import type { NewSource, ToolFact } from "#src/runtime/toolbox/tool-source.ts";
import { Toolbox } from "#src/runtime/toolbox/toolbox.ts";
import { ConductorError } from "#src/shared/core.ts";

const toolDirs: string[] = [];

export function deleteToolDirs(): void {
  for (const dir of toolDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** A keychain that only this test sees. */
export function memorySecrets(): SecretStore & { readonly values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    get: (name) => Promise.resolve(values.get(name) ?? null),
    set: (name, value) => Promise.resolve(void values.set(name, value)),
    delete: (name) => Promise.resolve(values.delete(name)),
  };
}

export const mailTools: readonly ToolFact[] = [
  { name: "mail_search", description: "Finds messages by words", inputSchema: { type: "object" }, isReading: true },
  { name: "mail_send", description: "Sends a message", inputSchema: { type: "object" }, isReading: false },
];

export const mailSource: NewSource = {
  name: "mail",
  connection: { kind: "web", url: "https://mcp.mail.test/mcp", headers: { Authorization: "Bearer very-secret" } },
};

/** A toolbox whose services are made up: "locked" wants a sign-in, "broken" never answers. */
export function testToolbox() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "conductor-tools-")));
  toolDirs.push(dir);
  const secrets = memorySecrets();
  const store = new SourceStore(secrets, dir);
  const calls: { readonly tool: string; readonly input: Readonly<Record<string, unknown>> }[] = [];
  let openCount = 0;
  const openLink = (_store: SourceStore, source: string): Promise<ToolLink> => {
    if (source === "locked") return Promise.reject(new SignInNeededError());
    if (source === "broken")
      return Promise.reject(new ConductorError("internal", "nobody is there: https://broken.test/key-in-here/mcp?k=1"));
    openCount += 1;
    let isOpen = true;
    return Promise.resolve({
      isOpen: () => isOpen,
      tools: () => Promise.resolve([...mailTools]),
      call(tool, input): Promise<ToolReply> {
        calls.push({ tool, input });
        return Promise.resolve({ parts: [{ type: "text", text: `${tool} done` }], hasFailed: false });
      },
      close() {
        isOpen = false;
        return Promise.resolve();
      },
    });
  };
  const toolbox = new Toolbox({ store, openLink, openPage: () => undefined });
  return { toolbox, store, secrets, dir, calls, openCount: () => openCount };
}
