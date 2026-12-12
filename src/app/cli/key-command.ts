import { dropGoKey, keepGoKey } from "#src/runtime/program/model-gate.ts";
import { ConductorError } from "#src/shared/core.ts";

const GUIDE_TEXT = [
  "OpenCode Go key: make a personal API key at https://opencode.ai/console under Account, Personal API keys.",
  "It is kept in the keychain of this computer. No agent and no project can read it.",
].join("\n");

/** `conductor key`: the owner types the key here once. It is never shown, logged or written to a file. */
export async function handleKeyCommand(isRemoved: boolean, out: (text: string) => void): Promise<number> {
  if (isRemoved) {
    out((await dropGoKey()) ? "The OpenCode Go key is removed." : "There was no OpenCode Go key.");
    return 0;
  }
  if (!process.stdin.isTTY)
    throw new ConductorError("invalid_input", "run `conduct key` in a terminal and type it there");
  out(GUIDE_TEXT);
  const key = await readHidden("Key (not shown while you paste it): ");
  if (!key) throw new ConductorError("invalid_input", "no key was given");
  await keepGoKey(key);
  out("The key works and is kept. /model in the chat now offers the OpenCode Go models.");
  return 0;
}

async function readHidden(promptText: string): Promise<string> {
  const { stdin, stdout } = process;
  stdout.write(promptText);
  stdin.setRawMode(true);
  let text = "";
  try {
    for await (const chunk of stdin) {
      const part = Bun.stripANSI(String(chunk)).replace(/\[20[01]~/g, "");
      if (part.includes("\u0003")) throw new ConductorError("conflict", "nothing was changed");
      text = part.includes("\u007f") ? "" : text + part;
      if (/[\r\n]/.test(part)) break;
    }
    return text.trim();
  } finally {
    stdin.setRawMode(false);
    stdout.write("\n");
  }
}
