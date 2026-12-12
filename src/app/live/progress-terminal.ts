import { LiveTerminal, type TerminalOutput } from "#src/app/live/live-terminal.ts";
import { drawFrame } from "#src/app/live/run-frame.ts";
import { type RunSnapshot, readRunSnapshot } from "#src/app/live/run-snapshot.ts";
import type { Conductor } from "#src/engine/service.ts";

export const REDRAW_MS = 500;

/** The live screen over a set of ideas: redrawn while they run, left as a summary at the end. */
export class ProgressTerminal {
  private readonly conductor: Conductor;
  private readonly terminal: TerminalOutput;
  private readonly liveTerminal: LiveTerminal;
  private readonly isColor: boolean;
  private beat = 0;

  constructor(conductor: Conductor, terminal: TerminalOutput) {
    this.conductor = conductor;
    this.terminal = terminal;
    this.liveTerminal = new LiveTerminal(terminal);
    this.isColor = !process.env["NO_COLOR"];
  }

  async draw(taskIdList: readonly string[], hint: string): Promise<RunSnapshot> {
    const snapshot = await readRunSnapshot(this.conductor, taskIdList);
    this.beat += 1;
    this.liveTerminal.draw(this.lines(snapshot, this.terminal.rows, hint));
    return snapshot;
  }

  /** Gives the terminal back and leaves the last state in the owner's scrollback. */
  async finish(taskIdList: readonly string[], hint: string): Promise<void> {
    const snapshot = await readRunSnapshot(this.conductor, taskIdList);
    this.liveTerminal.close();
    this.terminal.write(`${this.lines(snapshot, Number.MAX_SAFE_INTEGER, hint).join("\n")}\n`);
  }

  close(): void {
    this.liveTerminal.close();
  }

  private lines(snapshot: RunSnapshot, height: number, hint: string): string[] {
    return drawFrame(snapshot, { width: this.terminal.columns, height, isColor: this.isColor, beat: this.beat, hint });
  }
}
