import type { TerminalOutput } from "#src/app/live/live-terminal.ts";

/** Puts text on the clipboard of the computer the owner sits at. */
export function copyText(text: string, terminal: TerminalOutput): void {
  const isLocal = !process.env["SSH_CONNECTION"];
  if (process.platform === "darwin" && isLocal) {
    const run = Bun.spawnSync(["/usr/bin/pbcopy"], {
      stdin: Buffer.from(text),
      env: { ...process.env, LC_ALL: "en_US.UTF-8" },
    });
    if (run.exitCode === 0) return;
  }
  // The terminal itself is asked to copy; that also works over a remote connection.
  terminal.write(`\u001b]52;c;${Buffer.from(text).toString("base64")}\u0007`);
}
