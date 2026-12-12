/** Where a live screen is drawn. Tests pass their own. */
export interface TerminalOutput {
  readonly columns: number;
  readonly rows: number;
  write(text: string): unknown;
}

const ENTER_CODE = "\u001b[?1049h\u001b[?25l\u001b[2J";
const LEAVE_CODE = "\u001b[?25h\u001b[?1049l";
/** Pastes arrive marked as pastes, the wheel as keys, and the mouse with where it is while a button is down. */
const INPUT_ON_CODE = "\u001b[?2004h\u001b[?1002h\u001b[?1006h";
const INPUT_OFF_CODE = "\u001b[?1006l\u001b[?1002l\u001b[?2004l";

export interface TextCursor {
  /** Counted from zero, like the x. */
  readonly y: number;
  readonly x: number;
}

/**
 * Draws frames in the terminal's second screen, so a resize never garbles them
 * and the owner's own scrollback is untouched. Closing it, or the process
 * ending in any way that runs exit handlers, gives the terminal back.
 */
export class LiveTerminal {
  private readonly terminal: TerminalOutput;
  private readonly hasInput: boolean;
  private isOpen = false;
  private readonly onExit = () => this.close();

  constructor(terminal: TerminalOutput, options: { readonly hasInput: boolean } = { hasInput: false }) {
    this.terminal = terminal;
    this.hasInput = options.hasInput;
  }

  draw(lines: readonly string[], cursor: TextCursor | null = null): void {
    if (!this.isOpen) {
      this.isOpen = true;
      process.once("exit", this.onExit);
      this.terminal.write(this.hasInput ? ENTER_CODE + INPUT_ON_CODE : ENTER_CODE);
    }
    // One synchronized write, so a redraw never flickers.
    const body = lines.map((line) => `${line}\u001b[K`).join("\r\n");
    const cursorCode = cursor ? `\u001b[${cursor.y + 1};${cursor.x + 1}H\u001b[?25h` : "\u001b[?25l";
    this.terminal.write(`\u001b[?2026h\u001b[H${body}\u001b[J${cursorCode}\u001b[?2026l`);
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    process.removeListener("exit", this.onExit);
    this.terminal.write(this.hasInput ? INPUT_OFF_CODE + LEAVE_CODE : LEAVE_CODE);
  }
}

/** The owner's terminal, or null when the output goes to a file, a pipe or another program. */
export function ownerTerminal(env: Readonly<Record<string, string | undefined>> = process.env): TerminalOutput | null {
  const { stdout } = process;
  return stdout.isTTY && env["TERM"] !== "dumb" ? stdout : null;
}
