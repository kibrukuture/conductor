import { type ChatHost, ChatTerminal } from "#src/app/chat/chat-terminal.ts";
import type { TerminalOutput } from "#src/app/live/live-terminal.ts";

/** Opens the chatTerminal on the owner's terminal and gives the terminal back as it was, however it ends. */
export async function openChat(host: ChatHost, terminal: TerminalOutput): Promise<number> {
  const { stdin, stdout } = process;
  const chatTerminal = new ChatTerminal(host, terminal);
  const handleStop = () => chatTerminal.close();
  const handleChange = () => chatTerminal.redraw();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, handleStop);
  stdout.on("resize", handleChange);
  stdin.setRawMode(true);
  try {
    await chatTerminal.run(stdin);
    return 0;
  } finally {
    stdin.setRawMode(false);
    stdin.destroy();
    stdout.removeListener("resize", handleChange);
    for (const signal of signals) process.removeListener(signal, handleStop);
  }
}
