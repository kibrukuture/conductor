/** Where a live screen is drawn. Tests pass their own. */
export interface TerminalOutput {
  readonly columns: number;
  readonly rows: number;
  write(text: string): unknown;
}

const ENTER_CODE = "\u001b[?1049h\u001b[?25l\u001b[2J";
const LEAVE_CODE = "\u001b[?25h\u001b[?1049l";

/**
 * Draws frames in the terminal's second screen, so a resize never garbles them
 * and the owner's own scrollback is untouched. Closing it, or the process
 * ending in any way that runs exit handlers, gives the terminal back.
 */
export class LiveTerminal {
  private readonly terminal: TerminalOutput;
  private isOpen = false;
  private readonly onExit = () => this.close();

  constructor(terminal: TerminalOutput) {
    this.terminal = terminal;
  }

  draw(lines: readonly string[]): void {
    if (!this.isOpen) {
      this.isOpen = true;
      process.once("exit", this.onExit);
      this.terminal.write(ENTER_CODE);
    }
    // One synchronized write, so a redraw never flickers.
    const body = lines.map((line) => `${line}\u001b[K`).join("\r\n");
    this.terminal.write(`\u001b[?2026h\u001b[H${body}\u001b[J\u001b[?2026l`);
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    process.removeListener("exit", this.onExit);
    this.terminal.write(LEAVE_CODE);
  }
}

/** The owner's terminal, or null when the output goes to a file, a pipe or another program. */
export function ownerTerminal(env: Readonly<Record<string, string | undefined>> = process.env): TerminalOutput | null {
  const { stdout } = process;
  return stdout.isTTY && env["TERM"] !== "dumb" ? stdout : null;
}
