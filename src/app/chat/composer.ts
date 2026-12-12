import type { KeyEvent, KeyName } from "#src/app/chat/key-event.ts";
import type { OwnerFile } from "#src/engine/domain/task-files.ts";

/** The message being written. Every key makes a new state; nothing here draws or sends. */
export interface ComposerState {
  readonly text: string;
  /** Where the next letter goes, as an offset in `text`. */
  readonly cursor: number;
  readonly files: readonly OwnerFile[];
  /** Messages sent before, oldest first. */
  readonly history: readonly string[];
  /** Which of them is shown, or null while writing a new one. */
  readonly historyOffset: number | null;
}

export const EMPTY_COMPOSER_STATE: ComposerState = { text: "", cursor: 0, files: [], history: [], historyOffset: null };

const letters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function insertText(state: ComposerState, text: string): ComposerState {
  return replaceRange(state, state.cursor, state.cursor, text);
}

export function replaceRange(state: ComposerState, from: number, to: number, text: string): ComposerState {
  return {
    ...state,
    text: state.text.slice(0, from) + text + state.text.slice(to),
    cursor: from + text.length,
    historyOffset: null,
  };
}

export function applyKey(state: ComposerState, event: Exclude<KeyEvent, { kind: "mouse" }>): ComposerState {
  if (event.kind !== "key") return insertText(state, plainText(event.text));
  const action = KEY_ACTIONS[event.name];
  return action ? action(state) : state;
}

/** Pasted text may hold codes that would control the terminal once it is drawn. */
function plainText(text: string): string {
  return Bun.stripANSI(text.replaceAll("\t", "  ")).replace(/[^\P{Cc}\n]/gu, "");
}

const moveTo = (state: ComposerState, cursor: number): ComposerState => ({ ...state, cursor });
const deleteTo = (state: ComposerState, offset: number): ComposerState =>
  replaceRange(state, Math.min(offset, state.cursor), Math.max(offset, state.cursor), "");

const KEY_ACTIONS: Readonly<Partial<Record<KeyName, (state: ComposerState) => ComposerState>>> = {
  newline: (state) => insertText(state, "\n"),
  left: (state) => moveTo(state, letterBefore(state)),
  right: (state) => moveTo(state, letterAfter(state)),
  home: (state) => moveTo(state, lineFrom(state)),
  end: (state) => moveTo(state, lineTo(state)),
  "word-left": (state) => moveTo(state, wordBefore(state)),
  "word-right": (state) => moveTo(state, wordAfter(state)),
  delete: (state) => deleteTo(state, letterAfter(state)),
  "delete-word": (state) => deleteTo(state, wordBefore(state)),
  "delete-line": (state) => deleteTo(state, lineFrom(state)),
  // With nothing left to delete, backspace takes the last attached file off.
  backspace: (state) =>
    state.cursor === 0 && state.files.length > 0
      ? { ...state, files: state.files.slice(0, -1) }
      : deleteTo(state, letterBefore(state)),
  up: (state) => moveLine(state, -1) ?? showHistory(state, -1),
  down: (state) => moveLine(state, 1) ?? showHistory(state, 1),
};

function letterBefore({ text, cursor }: ComposerState): number {
  return Array.from(letters.segment(text.slice(0, cursor))).at(-1)?.index ?? 0;
}

function letterAfter({ text, cursor }: ComposerState): number {
  const next = letters.segment(text.slice(cursor))[Symbol.iterator]().next();
  return next.done ? text.length : cursor + next.value.segment.length;
}

function wordBefore({ text, cursor }: ComposerState): number {
  return text.slice(0, cursor).replace(/\S+\s*$|\s+$/u, "").length;
}

function wordAfter({ text, cursor }: ComposerState): number {
  return cursor + (/^\s*\S+/u.exec(text.slice(cursor))?.[0].length ?? 0);
}

function lineFrom({ text, cursor }: ComposerState): number {
  return cursor === 0 ? 0 : text.lastIndexOf("\n", cursor - 1) + 1;
}

function lineTo({ text, cursor }: ComposerState): number {
  const to = text.indexOf("\n", cursor);
  return to < 0 ? text.length : to;
}

/** The same place one line up or down, or null when there is no such line. */
function moveLine(state: ComposerState, direction: number): ComposerState | null {
  const from = lineFrom(state);
  const lineOffset = state.cursor - from;
  const to = lineTo(state);
  if (direction < 0 ? from === 0 : to === state.text.length) return null;
  const lineState = moveTo(state, direction < 0 ? from - 1 : to + 1);
  return moveTo(state, Math.min(lineFrom(lineState) + lineOffset, lineTo(lineState)));
}

function showHistory(state: ComposerState, direction: number): ComposerState {
  // A message being written is never replaced by an old one.
  if (state.historyOffset === null && (state.text || direction > 0)) return state;
  const offset = (state.historyOffset ?? state.history.length) + direction;
  if (offset < 0) return state;
  const text = state.history[offset];
  if (text === undefined) return { ...state, text: "", cursor: 0, historyOffset: null };
  return { ...state, text, cursor: text.length, historyOffset: offset };
}

/** The text cut into rows of a width, and the row and lineOffset the cursor is in. */
export function composerRows(
  state: Pick<ComposerState, "text" | "cursor">,
  width: number,
): { readonly rows: readonly string[]; readonly cursorY: number; readonly cursorX: number } {
  const rows: string[] = [""];
  let rowWidth = 0;
  let cursorY = 0;
  let cursorX = 0;
  const startRow = () => {
    rows.push("");
    rowWidth = 0;
  };
  for (const { segment, index } of letters.segment(`${state.text} `)) {
    const isLast = index === state.text.length;
    const segmentWidth = Bun.stringWidth(segment);
    if (segment !== "\n" && rowWidth + segmentWidth > width) startRow();
    if (index <= state.cursor) {
      cursorY = rows.length - 1;
      cursorX = rowWidth;
    }
    if (isLast) break;
    if (segment === "\n") startRow();
    else {
      rows[rows.length - 1] += segment;
      rowWidth += segmentWidth;
    }
  }
  return { rows, cursorY, cursorX };
}
