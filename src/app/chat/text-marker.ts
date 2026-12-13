import type { KeyEvent } from "#src/app/chat/key-event.ts";
import type { TextCursor } from "#src/app/live/live-terminal.ts";

type MouseEventKey = Extract<KeyEvent, { kind: "mouse" }>;

/** Clicks this close together on one spot pick a word, then the line. */
const CLICK_WINDOW_MS = 400;
/** How long the marked text stays marked after it was copied. */
const MARK_MS = 1_000;
const WORD_LIMIT = 4_000;

/**
 * Marks text on the screen with the mouse. While the button is down the screen
 * stands still, so the text does not move away under the pointer.
 */
export class TextMarker {
  private lines: readonly string[] = [];
  private anchor: TextCursor = { y: 0, x: 0 };
  /** The last marked cell, or null when nothing is marked. */
  private head: TextCursor | null = null;
  private isActive = false;
  /** Where a second column begins. Marking stays in the column it began in. */
  private splitX: number | null = null;
  private clickCount = 0;
  private pressedAt = 0;
  private releasedAt = 0;

  isHeld(): boolean {
    return this.isActive;
  }

  clear(): void {
    this.isActive = false;
    this.head = null;
  }

  /** The lines to show: the new ones, or the ones being marked. */
  draw(lines: readonly string[], splitX: number | null = null): readonly string[] {
    if (!this.isActive) {
      this.lines = lines;
      this.splitX = splitX;
      if (this.head && Date.now() - this.releasedAt > MARK_MS) this.head = null;
    }
    return this.lines.map((line, y) => {
      const { from, to } = this.columnsOf(y);
      if (to <= from) return line;
      const markedText = Bun.stripANSI(Bun.sliceAnsi(line, from, to));
      return `${Bun.sliceAnsi(line, 0, from)}\u001b[7m${markedText}\u001b[27m${Bun.sliceAnsi(line, to)}`;
    });
  }

  /** Follows the mouse. When the button is let go, returns the marked text, or null when there is none. */
  handleMouse({ phase, y, x }: MouseEventKey): string | null {
    if (phase === "press") {
      const isRepeated =
        Date.now() - this.pressedAt < CLICK_WINDOW_MS && this.anchor.y === y && Math.abs(this.anchor.x - x) <= 1;
      this.clickCount = isRepeated ? this.clickCount + 1 : 1;
      this.pressedAt = Date.now();
      this.isActive = true;
      this.anchor = { y, x };
      this.head = null;
      if (this.clickCount > 1) this.markAround(y, x);
      return null;
    }
    if (!this.isActive) return null;
    const hasOffset = y !== this.anchor.y || x !== this.anchor.x;
    if (this.clickCount === 1 && (hasOffset || this.head)) this.head = { y, x };
    if (phase === "drag") return null;
    this.isActive = false;
    this.releasedAt = Date.now();
    return this.markedText() || null;
  }

  /** The word under the pointer, or the whole line from the third click on. */
  private markAround(y: number, x: number): void {
    const { left, right } = this.columnAt(x);
    const text = Bun.sliceAnsi(Bun.stripANSI(this.lines[y] ?? ""), left, right);
    const pattern = this.clickCount === 2 ? /\S+/g : /\S(?:.*\S)?/g;
    for (const match of text.matchAll(pattern)) {
      const from = left + Bun.stringWidth(text.slice(0, match.index));
      const to = from + Bun.stringWidth(match[0]);
      if (this.clickCount === 2 && (x < from || x >= to)) continue;
      this.anchor = { y, x: from };
      this.head = { y, x: to - 1 };
      return;
    }
  }

  private columnAt(x: number): { readonly left: number; readonly right: number } {
    if (this.splitX === null) return { left: 0, right: Number.MAX_SAFE_INTEGER };
    return x < this.splitX ? { left: 0, right: this.splitX } : { left: this.splitX, right: Number.MAX_SAFE_INTEGER };
  }

  /** The marked columns of one row; `to` is the first one after them. */
  private columnsOf(y: number): { readonly from: number; readonly to: number } {
    if (!this.head) return { from: 0, to: 0 };
    const hasOrder = this.head.y > this.anchor.y || (this.head.y === this.anchor.y && this.head.x >= this.anchor.x);
    const [first, last] = hasOrder ? [this.anchor, this.head] : [this.head, this.anchor];
    if (y < first.y || y > last.y) return { from: 0, to: 0 };
    const { left, right } = this.columnAt(this.anchor.x);
    const width = Math.min(right, Bun.stringWidth(this.lines[y] ?? ""));
    const from = Math.max(left, y === first.y ? first.x : 0);
    return { from, to: Math.min(width, y === last.y ? last.x + 1 : width) };
  }

  private markedText(): string {
    const rows = this.lines.flatMap((line, y) => {
      const { from, to } = this.columnsOf(y);
      const isInside =
        this.head && y >= Math.min(this.anchor.y, this.head.y) && y <= Math.max(this.anchor.y, this.head.y);
      return isInside ? [plainRow(Bun.sliceAnsi(Bun.stripANSI(line), from, Math.max(from, to)))] : [];
    });
    const [firstRow = "", ...laterRows] = rows;
    const marginSizes = laterRows.filter(Boolean).map((row) => row.length - row.trimStart().length);
    const marginSize = marginSizes.length > 0 ? Math.min(...marginSizes) : 0;
    return [firstRow.trimStart(), ...laterRows.map((row) => row.slice(marginSize))].join("\n").trim();
  }
}

/** Without what the screen draws around the text: the message box and the marks at the left. */
function plainRow(row: string): string {
  return row
    .replace(/^\s*│/, " ")
    .replace(/\s*│\s*$/, "")
    .replace(/^(\s*)[❯┃┊]/, "$1 ")
    .trimEnd();
}

/**
 * The screen breaks long lines. When the marked text is part of a message, the
 * message's own text is taken, with only its own line breaks.
 */
export function unwrappedText(text: string, bodies: readonly string[]): string {
  const words = text.split(/\s+/).filter(Boolean);
  if (!text.includes("\n") || words.length > WORD_LIMIT) return text;
  const pattern = new RegExp(words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*"), "u");
  for (const body of bodies) {
    const match = pattern.exec(body);
    if (match) return match[0];
  }
  return text;
}
