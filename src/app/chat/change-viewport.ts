import { codeRows, drawChanges, nextFindingRow } from "#src/app/chat/change-frame.ts";
import { type ChangeSet, readChangeSet } from "#src/app/chat/change-set.ts";
import type { ChatFrameOptions } from "#src/app/chat/chat-frame.ts";
import type { KeyEvent } from "#src/app/chat/key-event.ts";
import { checkRules, type RuleFinding, type RuleReport } from "#src/app/chat/rule-check.ts";
import type { Conductor } from "#src/engine/service.ts";

/** How often the changes are read again while the agent still writes. */
const REREAD_MS = 5_000;
const WHEEL_ROWS = 3;

/** The open changes view: which file, how far down, and what the rules said. */
export class ChangeViewport {
  private readonly conductor: Conductor;
  private changes: ChangeSet | null = null;
  private report: RuleReport = { state: "checking" };
  private taskId = "";
  private readAt = 0;
  private fileOffset = 0;
  private rowOffset = 0;
  private height = 0;

  constructor(conductor: Conductor) {
    this.conductor = conductor;
  }

  get isOpen(): boolean {
    return this.changes !== null;
  }

  open(taskId: string, onChange: () => void): void {
    this.taskId = taskId;
    this.fileOffset = 0;
    this.rowOffset = 0;
    this.read(onChange);
  }

  close(): void {
    this.changes = null;
  }

  draw(options: ChatFrameOptions): string[] {
    this.height = options.height;
    if (!this.changes) return [];
    const { fileOffset, rowOffset } = this;
    return drawChanges(this.changes, this.report, { ...options, fileOffset, rowOffset });
  }

  /** Reads again when the agent may have written more. */
  refresh(onChange: () => void): void {
    if (this.changes?.isOpen && Date.now() - this.readAt >= REREAD_MS) this.read(onChange);
  }

  handleKey(event: KeyEvent, onChange: () => void): void {
    if (event.kind === "text") {
      if (event.text === " ") this.move(this.pageRows());
      else if (event.text === "n") this.moveToFinding();
      else if (event.text === "q") this.close();
      else if (event.text === "r") this.read(onChange);
      return;
    }
    if (event.kind !== "key") return;
    switch (event.name) {
      case "escape":
        this.close();
        return;
      case "up":
      case "left":
        this.openFile(this.fileOffset - 1);
        return;
      case "down":
      case "right":
      case "tab":
        this.openFile(this.fileOffset + 1);
        return;
      case "wheel-up":
        this.move(-WHEEL_ROWS);
        return;
      case "wheel-down":
        this.move(WHEEL_ROWS);
        return;
      case "page-up":
        this.move(-this.pageRows());
        return;
      case "page-down":
        this.move(this.pageRows());
        return;
      default:
        return;
    }
  }

  private read(onChange: () => void): void {
    const previous = this.changes;
    this.readAt = Date.now();
    const changes = this.readSet();
    if (!changes) return;
    this.changes = changes;
    this.fileOffset = Math.max(0, Math.min(this.fileOffset, changes.files.length - 1));
    if (previous?.ref === changes.ref) return;
    this.report = { state: "checking" };
    void checkRules(this.conductor.workspaceRoot, changes).then((report) => {
      // A newer reading has its own check.
      if (this.changes?.ref !== changes.ref) return;
      this.report = report;
      onChange();
    });
  }

  /** While the view is open a failed reading keeps what is shown: the step may just have moved on. */
  private readSet(): ChangeSet | null {
    try {
      return readChangeSet(this.conductor, this.taskId);
    } catch (error) {
      if (this.changes) return null;
      throw error;
    }
  }

  private openFile(offset: number): void {
    const count = this.changes?.files.length ?? 0;
    if (offset < 0 || offset >= count) return;
    this.fileOffset = offset;
    this.rowOffset = 0;
  }

  private move(rows: number): void {
    const limit = Math.max(0, this.rows().length - this.pageRows());
    this.rowOffset = Math.max(0, Math.min(limit, this.rowOffset + rows));
  }

  private pageRows(): number {
    return Math.max(1, this.height - 10);
  }

  private rows(): readonly string[] {
    const file = this.changes?.files[this.fileOffset];
    if (!file) return [];
    return codeRows(file, this.findingsFor(file.path), { width: 80, isColor: false });
  }

  private findingsFor(path: string): readonly RuleFinding[] {
    return this.report.state === "checked" ? this.report.findings.filter((finding) => finding.file === path) : [];
  }

  /** The next broken rule in this file, or in the next file that has one. */
  private moveToFinding(): void {
    const row = nextFindingRow(this.rows(), this.rowOffset);
    if (row !== null) {
      this.rowOffset = row;
      return;
    }
    const files = this.changes?.files ?? [];
    const offset = files.findIndex((file, index) => index > this.fileOffset && this.findingsFor(file.path).length > 0);
    if (offset < 0) return;
    this.openFile(offset);
    this.rowOffset = nextFindingRow(this.rows(), -2) ?? 0;
  }
}
