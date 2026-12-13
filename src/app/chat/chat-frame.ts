import { drawAnswerState } from "#src/app/answer/answer-frame.ts";
import type { AnswerState } from "#src/app/answer/answer-state.ts";
import { drawRichText } from "#src/app/answer/rich-text.ts";
import { isImageFile } from "#src/app/chat/attached-file.ts";
import type { ChatMessage } from "#src/app/chat/chat-message.ts";
import { type ComposerState, composerRows } from "#src/app/chat/composer.ts";
import type { MenuEntry } from "#src/app/chat/menu-entry.ts";
import { drawToolPanel, drawToolRequest, type ToolPanelView } from "#src/app/chat/tool-panel.ts";
import { CREATOR_TEXT } from "#src/app/creator-text.ts";
import type { TextCursor } from "#src/app/live/live-terminal.ts";
import {
  cleanText,
  clipText,
  colored,
  drawIdea,
  drawRail,
  frameWidth,
  isEnded,
  lineColorAt,
  placeText,
  shortIdeaLine,
  spreadText,
  wrapText,
} from "#src/app/live/run-frame.ts";
import type { IdeaSnapshot } from "#src/app/live/run-snapshot.ts";
import type { ToolRequest } from "#src/runtime/toolbox/toolbox.ts";

/** Everything the chat shows at one moment. */
export interface ChatSnapshot {
  readonly project: string;
  readonly base: string;
  /** The picked model without its service, or null when none is set up. */
  readonly model: string | null;
  readonly messages: readonly ChatMessage[];
  /** The orders by task, in the order they were given. */
  readonly orders: ReadonlyMap<string, IdeaSnapshot>;
  /** What was built here before this chat, shown while it is empty. */
  readonly lastTitle: string | null;
  readonly composerState: ComposerState;
  readonly menuList: { readonly entries: readonly MenuEntry[]; readonly offset: number; readonly title: string } | null;
  /** One short line about the last key or command. */
  readonly noticeText: string | null;
  /** What Conductor is busy with that is not an order, such as a question. */
  readonly busyText: string | null;
  /** What the agent does and thinks for the answer it is working on. */
  readonly answerState: AnswerState;
  /** The answer as far as it is written. */
  readonly answerText: string | null;
  /** What was done for an answer, by message. */
  readonly workTexts: ReadonlyMap<string, string>;
  /** A use of a connected service that waits for the owner's yes. */
  readonly toolRequest: ToolRequest | null;
  readonly isStopped: boolean;
  /** How many rows the owner scrolled back. */
  readonly scrollOffset: number;
}

export interface ChatFrameOptions {
  readonly width: number;
  readonly height: number;
  readonly isColor: boolean;
  readonly beat: number;
}

export interface ChatFrame {
  readonly lines: readonly string[];
  readonly cursor: TextCursor;
  /** The furthest the owner can scroll back. */
  readonly scrollLimit: number;
}

export interface SplitFrame extends Omit<ChatFrame, "cursor"> {
  /** Nowhere while the owner is in the toolbox. */
  readonly cursor: TextCursor | null;
  /** The column where the toolbox begins, or null when it is not beside the chat. */
  readonly splitX: number | null;
}

const PANEL_MIN_WIDTH = 34;
const PANEL_MAX_WIDTH = 46;
const PANEL_GAP = 4;
/** A chat narrower than this is worse than a toolbox that has to be opened. */
const CHAT_MIN_WIDTH = 72;
/** Where the name stands, below one empty row. */
const HEAD_ROW = 1;
const MENU_LIMIT = 8;
const COMPOSER_LIMIT = 8;
const RAIL_LIMIT = 3;
const RAIL_WIDTH = 36;
const MESSAGE_LIMIT = 60;
const FULL_HEIGHT = 10_000;
const BEAT_SYMBOLS = ["◐", "◓", "◑", "◒"] as const;

/** The chat with the toolbox to the right of it, or over it when the window is too narrow for both. */
export function drawChatWithTools(
  snapshot: ChatSnapshot,
  panelView: ToolPanelView,
  options: ChatFrameOptions,
): SplitFrame {
  const chatWidth = frameWidth(options.width - PANEL_GAP - PANEL_MIN_WIDTH);
  const isWide = options.width - PANEL_GAP - PANEL_MIN_WIDTH > CHAT_MIN_WIDTH;
  if (!isWide) {
    const frame = drawChat(snapshot, options);
    if (!panelView.focus) return { ...frame, splitX: null };
    const panelWidth = Math.min(PANEL_MAX_WIDTH + PANEL_GAP, options.width - 1);
    const panelLines = drawToolPanel(panelView, { ...options, width: panelWidth });
    const lines = frame.lines.map((_line, y) => (panelLines[y] ? ` ${panelLines[y]}` : ""));
    return { lines, cursor: null, scrollLimit: frame.scrollLimit, splitX: null };
  }
  const splitX = chatWidth + PANEL_GAP;
  const width = Math.min(PANEL_MAX_WIDTH, options.width - splitX - 1);
  const panelLines = drawToolPanel(panelView, { ...options, width });
  const frame = drawChat(snapshot, { ...options, width: chatWidth + 1 });
  const lines = frame.lines.map((line, y) => {
    const panelLine = panelLines[y];
    if (!panelLine) return line;
    const gapWidth = Math.max(0, splitX - Bun.stringWidth(line));
    // The toolbox is a branch of Conductor's own line, so the track runs over to it.
    const gapText =
      y === HEAD_ROW ? ` ${colored("cyan", "━".repeat(gapWidth - 1), options.isColor)}` : " ".repeat(gapWidth);
    return `${line}${gapText}${panelLine}`;
  });
  return { lines, cursor: panelView.focus ? null : frame.cursor, scrollLimit: frame.scrollLimit, splitX };
}

export function drawChat(snapshot: ChatSnapshot, options: ChatFrameOptions): ChatFrame {
  const width = frameWidth(options.width);
  const frameOptions = { ...options, width };
  const headLines = drawHead(snapshot, width, options.isColor);
  const composerBox = drawComposer(snapshot, frameOptions);
  const statusLines = drawStatus(snapshot, frameOptions);
  const height = Math.max(1, options.height - headLines.length - statusLines.length - composerBox.lines.length);
  const transcriptLines = isEmpty(snapshot)
    ? drawWelcome(snapshot.lastTitle, width, options.isColor)
    : drawTranscript(snapshot, { ...frameOptions, height });
  const scrollLimit = Math.max(0, transcriptLines.length - height);
  const from = scrollLimit - Math.min(snapshot.scrollOffset, scrollLimit);
  const shownLines = transcriptLines.slice(from, from + height);
  const paddingText = Array.from({ length: height - shownLines.length }, () => "");
  const upperLines = [...headLines, ...shownLines, ...paddingText, ...statusLines];
  return {
    lines: [...upperLines, ...composerBox.lines],
    cursor: { y: upperLines.length + composerBox.cursor.y, x: composerBox.cursor.x },
    scrollLimit,
  };
}

function drawStatus(snapshot: ChatSnapshot, options: ChatFrameOptions): string[] {
  if (snapshot.toolRequest) return drawToolRequest(snapshot.toolRequest, options);
  return snapshot.menuList ? drawMenu(snapshot.menuList, options) : drawRails(snapshot, options);
}

function isEmpty(snapshot: ChatSnapshot): boolean {
  return snapshot.messages.length === 0 && snapshot.orders.size === 0;
}

function drawHead(snapshot: ChatSnapshot, width: number, isColor: boolean): string[] {
  const name = `${colored("cyan", "━━━●", isColor)}  ${colored("bold", "Conductor", isColor)}`;
  const modelText = snapshot.model ? cleanText(snapshot.model) : "no model";
  const placeText = [cleanText(snapshot.project), cleanText(snapshot.base), modelText].filter(Boolean).join("  ");
  return ["", spreadText(` ${name}`, colored("dim", clipText(placeText, width - 20), isColor), width), ""];
}

function drawWelcome(lastTitle: string | null, width: number, isColor: boolean): string[] {
  const lines = [
    "Say it in your own words. Software is planned, built, checked and merged.",
    "Ask anything too: I look things up, read your files and do small jobs, in any folder you name.",
  ];
  return [
    "",
    ` ${colored("cyan", "●", isColor)}  ${colored("bold", "What should I do?", isColor)}`,
    ...lines.flatMap((line) => wrapText(line, width - 5, 3)).map((line) => ` ${colored("dim", "┊", isColor)}  ${line}`),
    ...(lastTitle
      ? [
          ` ${colored("dim", "┊", isColor)}`,
          ` ${colored("green", "◉", isColor)}  ${colored("dim", clipText(`Last built: ${cleanText(lastTitle)}`, width - 5), isColor)}`,
        ]
      : [` ${colored("dim", "◎", isColor)}`]),
    "",
    `    ${colored("dim", `Created by ${CREATOR_TEXT}`, isColor)}`,
  ];
}

function drawTranscript(snapshot: ChatSnapshot, options: ChatFrameOptions): string[] {
  const taskIds = [...snapshot.orders.keys()];
  const openId = [...snapshot.orders].find(([, order]) => !isEnded(order))?.[0] ?? taskIds.at(-1);
  const blocks = snapshot.messages.map((message) => {
    const order = message.task_id ? snapshot.orders.get(message.task_id) : undefined;
    if (!message.task_id || !order) return drawMessage(message, snapshot.workTexts.get(message.id), options);
    return drawOrder(
      snapshot,
      order,
      { offset: taskIds.indexOf(message.task_id), isFull: message.task_id === openId },
      options,
    );
  });
  const beatSymbol = BEAT_SYMBOLS[options.beat % BEAT_SYMBOLS.length] ?? "◐";
  const stateLines = drawAnswerState(snapshot.answerState, { ...options, beatSymbol });
  if (stateLines.length > 0) blocks.push(stateLines);
  if (snapshot.answerText) blocks.push(drawAnswer(snapshot.answerText, options));
  if (snapshot.busyText) {
    const symbol = colored("cyan", beatSymbol, options.isColor);
    blocks.push([
      ` ${symbol}  ${colored("dim", clipText(cleanText(snapshot.busyText), options.width - 5), options.isColor)}`,
    ]);
  }
  return blocks.flatMap((lines) => [...lines, ""]);
}

function drawOrder(
  snapshot: ChatSnapshot,
  orderSnapshot: IdeaSnapshot,
  place: { readonly offset: number; readonly isFull: boolean },
  { width, isColor, beat }: ChatFrameOptions,
): string[] {
  const lineOptions = { width, isColor, beat, base: snapshot.base, lineColor: lineColorAt(place.offset) };
  return place.isFull ? drawIdea(orderSnapshot, FULL_HEIGHT, lineOptions) : [shortIdeaLine(orderSnapshot, lineOptions)];
}

function wrappedBody(body: string, width: number): string[] {
  return body.split("\n").flatMap((line) => wrapText(cleanText(line), width - 5, MESSAGE_LIMIT));
}

function drawAnswer(body: string, { width, isColor }: ChatFrameOptions): string[] {
  return drawRichText(body, width - 5, isColor).map((line) => `    ${line}`.trimEnd());
}

function drawMessage(message: ChatMessage, workText: string | undefined, options: ChatFrameOptions): string[] {
  if (message.author === "conductor") {
    const workLines = workText ? ["", `    ${colored("dim", workText, options.isColor)}`] : [];
    return [...drawAnswer(message.body, options), ...workLines];
  }
  const { width, isColor } = options;
  const lines = wrappedBody(message.body, width);
  return lines.map((line, index) => {
    const pointerText = index === 0 ? colored("cyan", "❯", isColor) : " ";
    return ` ${pointerText}  ${colored("bold", line, isColor)}`;
  });
}

/** One row for each open order, so where the work is stays in sight while the owner reads or writes. */
function drawRails(snapshot: ChatSnapshot, { width, isColor }: ChatFrameOptions): string[] {
  const orders = [...snapshot.orders.values()];
  const openOrders = orders.filter((order) => !isEnded(order));
  if (openOrders.length === 0) return [""];
  const railWidth = Math.min(RAIL_WIDTH, Math.floor(width / 3));
  const railLines = openOrders.slice(0, RAIL_LIMIT).map((order) => {
    const lineColor = lineColorAt(orders.indexOf(order));
    const railLine = drawRail(order, { width: railWidth, isColor, lineColor });
    const railText = snapshot.isStopped ? "stopped" : placeText(order);
    const title = clipText(cleanText(order.title), Math.max(8, width - railWidth - Bun.stringWidth(railText) - 7));
    return spreadText(` ${railLine}  ${title}`, colored("dim", railText, isColor), width);
  });
  return ["", ...railLines];
}

function drawMenu(menuList: NonNullable<ChatSnapshot["menuList"]>, { width, isColor }: ChatFrameOptions): string[] {
  const from = Math.max(0, Math.min(menuList.offset - MENU_LIMIT + 2, menuList.entries.length - MENU_LIMIT));
  const labelWidth = Math.min(40, Math.max(...menuList.entries.map((entry) => Bun.stringWidth(entry.label))) + 3);
  const entryLines = menuList.entries.slice(from, from + MENU_LIMIT).map((entry, index) => {
    const isChosen = from + index === menuList.offset;
    const pointerText = isChosen ? colored("cyan", "❯", isColor) : " ";
    const label = clipText(cleanText(entry.label), entry.detail ? labelWidth - 2 : width - 8);
    const paddingText = " ".repeat(Math.max(1, labelWidth - Bun.stringWidth(label)));
    const detail = entry.isCurrent ? `${cleanText(entry.detail)}  in use`.trim() : cleanText(entry.detail);
    const labelText = isChosen ? colored("bold", label, isColor) : label;
    return clipText(` ${pointerText}  ${labelText}${paddingText}${colored("dim", detail, isColor)}`, width);
  });
  const hiddenCount = menuList.entries.length - entryLines.length;
  const titleText =
    hiddenCount > 0 ? `${menuList.title}, ${menuList.entries.length} in all` : cleanText(menuList.title);
  return ["", ` ${colored("dim", clipText(titleText, width - 2), isColor)}`, ...entryLines];
}

function drawComposer(
  snapshot: ChatSnapshot,
  { width, isColor }: ChatFrameOptions,
): { readonly lines: readonly string[]; readonly cursor: TextCursor } {
  const { composerState } = snapshot;
  const textWidth = width - 7;
  const { rows, cursorY, cursorX } = composerRows(composerState, textWidth);
  const from = Math.max(0, Math.min(cursorY - COMPOSER_LIMIT + 1, rows.length - COMPOSER_LIMIT));
  const shownRows = rows.slice(from, from + COMPOSER_LIMIT);
  const edgeText = colored("dim", "│", isColor);
  const boxLine = (left: string) => ` ${edgeText}${spreadText(` ${left}`, "", width - 3)}${edgeText}`;
  const textLines = shownRows.map((row, index) => {
    const pointerText = from + index === 0 ? colored("cyan", "❯", isColor) : " ";
    const isPlaceholder = composerState.text === "" && composerState.files.length === 0;
    return boxLine(`${pointerText} ${isPlaceholder ? colored("dim", placeholderText(snapshot), isColor) : row}`);
  });
  const fileLines = composerState.files.length > 0 ? [boxLine(filesText(composerState, width - 6, isColor))] : [];
  const hint = cleanHint(snapshot.noticeText) ?? "/ commands    @ files    ctrl+v picture    ctrl+c stop or close";
  const borderText = (left: string, right: string) =>
    ` ${colored("dim", `${left}${"─".repeat(width - 3)}${right}`, isColor)}`;
  const lines = [
    borderText("╭", "╮"),
    ...fileLines,
    ...textLines,
    borderText("╰", "╯"),
    ` ${colored(snapshot.noticeText ? "yellow" : "dim", clipText(hint, width - 2), isColor)}`,
  ];
  return { lines, cursor: { y: 1 + fileLines.length + cursorY - from, x: 5 + cursorX } };
}

/** An error in a notice may quote a file or a service; the spaces between hints stay. */
function cleanHint(text: string | null): string | null {
  return text?.split("    ").map(cleanText).join("    ") ?? null;
}

function placeholderText(snapshot: ChatSnapshot): string {
  if (snapshot.isStopped) return "Stopped. /resume continues";
  if (snapshot.busyText) return "Write the next one, or press esc to stop this";
  return "Ask or order anything";
}

function filesText(composerState: ComposerState, width: number, isColor: boolean): string {
  const fileTexts = composerState.files.map((file) => {
    const symbol = isImageFile(file) ? "▣" : "▤";
    return `${colored("magenta", symbol, isColor)} ${clipText(cleanText(file.name), 28)} ${colored("dim", sizeText(file.bytes), isColor)}`;
  });
  return clipText(fileTexts.join("   "), width);
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kilobyteCount = bytes / 1024;
  return kilobyteCount < 1024 ? `${Math.round(kilobyteCount)} KB` : `${(kilobyteCount / 1024).toFixed(1)} MB`;
}
