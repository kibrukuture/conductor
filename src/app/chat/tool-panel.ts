import {
  type Color,
  cleanText,
  clipText,
  colored,
  durationText,
  type FrameOptions,
  lineColorAt,
  spreadText,
  wrapText,
} from "#src/app/live/run-frame.ts";
import { sourceTitle, toolTitle } from "#src/runtime/toolbox/tool-source.ts";
import type { SourceView, ToolRequest } from "#src/runtime/toolbox/toolbox.ts";

/**
 * Draws the toolbox as the line that leaves Conductor's own: each group of
 * built-in tools and each connected service is a stop. While one is at work,
 * trains run down the track to it.
 */

type PanelOptions = Omit<FrameOptions, "hint">;

export interface OwnTool {
  readonly title: string;
  readonly isActive: boolean;
  readonly useCount: number;
}

export interface ToolPanelView {
  readonly ownTools: readonly OwnTool[];
  readonly sources: readonly SourceView[];
  /** Where the owner is in the panel, or null while they write in the chat. */
  readonly focus: {
    readonly source: string | null;
    /** The tool the pointer is on, when the service is open. */
    readonly toolOffset: number | null;
    /** What was typed or pasted so far, while a service is being added. */
    readonly inputText: string | null;
    readonly noticeText: string | null;
  } | null;
}

const MARGIN_TEXT = "   ";
const OWN_COLUMN = 18;
/** Trains follow each other at this many rows. */
const TRAIN_DISTANCE = 4;
const TOOL_ROWS = 14;
const NOTICE_LINES = 4;
const BEAT_SYMBOLS = ["◐", "◓", "◑", "◒"] as const;
const REQUEST_FIELD_LINES = 4;
const REQUEST_ROWS = 10;

interface Row {
  /** What the track looks like here, without its colour. */
  readonly track: "┃" | "┣" | "┠" | "┊" | "╰";
  readonly text: string;
  readonly isActive?: boolean;
  readonly isPointed?: boolean;
  readonly source?: string;
}

export function drawToolPanel(view: ToolPanelView, options: PanelOptions): string[] {
  const { width, height, isColor } = options;
  const toolCount = view.sources.reduce((sum, source) => sum + (isUsable(source) ? source.tools.length : 0), 0);
  const name = `${colored("cyan", "━━━◉", isColor)}  ${colored("bold", "Toolbox", isColor)}`;
  const countText = toolCount > 0 ? colored("dim", `${toolCount} tools`, isColor) : "";
  const tailRows = drawTail(view, options);
  const bodyRows: Row[] = [
    { track: "┃", text: "" },
    ...drawOwnTools(view.ownTools, options),
    { track: "┃", text: "" },
    ...drawSources(view, options),
  ];
  const room = Math.max(3, height - tailRows.length - 3);
  const rows = [...fittingRows(bodyRows, room, isColor), ...tailRows];
  const lastActive = rows.findLastIndex((row) => row.isActive);
  const lines = rows.map((row, index) => {
    const isTrain = index < lastActive && (index - options.beat) % TRAIN_DISTANCE === 0;
    const pointerText = row.isPointed ? colored("cyan", " ❯ ", isColor) : MARGIN_TEXT;
    return clipText(`${pointerText}${trackText(row.track, isTrain, isColor)}${row.text}`, width);
  });
  return ["", spreadText(name, countText, width), ...lines].slice(0, height);
}

function trackText(track: Row["track"], isTrain: boolean, isColor: boolean): string {
  if (isTrain) return colored("bold", "●", isColor);
  return colored(track === "┊" || track === "╰" ? "dim" : "cyan", track, isColor);
}

function isUsable(source: SourceView): boolean {
  return source.isOn && source.state === "ready";
}

/** What works stands first; what needs the owner is next, and what is off is last. */
export function sortedSources(sources: readonly SourceView[]): SourceView[] {
  const rankOf = (source: SourceView) => {
    if (!source.isOn) return 3;
    return { ready: 0, "sign-in": 1, failed: 2 }[source.state];
  };
  return sources.toSorted((a, b) => rankOf(a) - rankOf(b));
}

function beatSymbol(beat: number): string {
  return BEAT_SYMBOLS[beat % BEAT_SYMBOLS.length] ?? "◐";
}

function drawOwnTools(tools: readonly OwnTool[], { isColor, beat }: PanelOptions): Row[] {
  const cells = tools.map(({ title, isActive, useCount }) => {
    const symbol = isActive ? beatSymbol(beat) : "●";
    const color: Color = isActive || useCount > 0 ? "green" : "cyan";
    const cellText = `${colored(color, symbol, isColor)} ${isActive ? colored("bold", title, isColor) : title}`;
    return `${cellText}${" ".repeat(Math.max(1, OWN_COLUMN - title.length - 2))}`;
  });
  const rows: Row[] = [];
  for (let offset = 0; offset < cells.length; offset += 2) {
    const isActive = tools.slice(offset, offset + 2).some((tool) => tool.isActive);
    const text = `${colored("cyan", "━", isColor)}${cells[offset] ?? ""}${cells[offset + 1] ?? ""}`;
    rows.push({ track: "┣", text, isActive });
  }
  return rows;
}

function drawSources(view: ToolPanelView, options: PanelOptions): Row[] {
  const sources = sortedSources(view.sources);
  if (sources.length === 0) {
    return [{ track: "┊", text: colored("dim", "  Nothing is connected yet", options.isColor) }];
  }
  return sources.flatMap((source) => {
    const color = lineColorAt(view.sources.findIndex(({ name }) => name === source.name));
    const isFocused = view.focus?.source === source.name;
    const toolOffset = isFocused ? (view.focus?.toolOffset ?? null) : null;
    const stop = drawStop(source, color, isFocused && toolOffset === null, options);
    if (toolOffset !== null) return [stop, ...drawTools(source, toolOffset, options)];
    return source.activeUse ? [stop, drawUse(source, color, options)] : [stop];
  });
}

function drawStop(source: SourceView, color: Color, isPointed: boolean, options: PanelOptions): Row {
  const { isColor, width, beat } = options;
  const isActive = source.activeUse !== null;
  const title = sourceTitle(source.name);
  const rowOf = (track: Row["track"], branch: string, name: string, right: string): Row => ({
    track,
    text: spreadText(`${branch} ${name}`, right, width - MARGIN_TEXT.length - 1),
    isActive: isActive || source.isBusy,
    isPointed,
    source: source.name,
  });
  const brightTitle = isPointed || isActive ? colored("bold", title, isColor) : title;
  const faintTitle = isPointed ? colored("bold", title, isColor) : colored("dim", title, isColor);
  if (source.isBusy) {
    const branch = colored(color, `━━${beatSymbol(beat)}`, isColor);
    return rowOf("┣", branch, brightTitle, colored("dim", "connecting", isColor));
  }
  if (!source.isOn) {
    return rowOf("┠", colored("dim", "┄┄○", isColor), faintTitle, colored("dim", "off", isColor));
  }
  if (source.state === "sign-in") {
    return rowOf("┠", colored("yellow", "┄┄◌", isColor), brightTitle, colored("yellow", "sign in", isColor));
  }
  if (source.state === "failed") {
    return rowOf("┠", colored("red", "┄┄✗", isColor), brightTitle, colored("red", "no answer", isColor));
  }
  const symbol = isActive ? beatSymbol(beat) : "●";
  const usedText = source.useCount > 0 ? `used ${source.useCount}x   ` : "";
  const rightText = `${colored("green", usedText, isColor)}${colored("dim", String(source.tools.length), isColor)}`;
  return rowOf("┣", colored(color, `━━${symbol}`, isColor), brightTitle, rightText);
}

function drawUse(source: SourceView, color: Color, { isColor, width }: PanelOptions): Row {
  const { activeUse } = source;
  const title = activeUse ? toolTitle(source.name, activeUse.tool) : "";
  const timeText = activeUse ? durationText(Date.now() - activeUse.startedAt) : "";
  return {
    track: "┃",
    text: spreadText(
      `  ${colored(color, `╰ ${title}`, isColor)}`,
      colored(color, timeText, isColor),
      width - MARGIN_TEXT.length - 1,
    ),
  };
}

/** The tools of an open service: which run by themselves and which ask first. */
function drawTools(source: SourceView, offset: number, { isColor, width }: PanelOptions): Row[] {
  const { tools } = source;
  if (tools.length === 0) return [{ track: "┃", text: colored("dim", "    no tools", isColor) }];
  const from = Math.max(0, Math.min(offset - TOOL_ROWS + 3, tools.length - TOOL_ROWS));
  const rows = tools.slice(from, from + TOOL_ROWS).map((tool, index): Row => {
    const isPointed = from + index === offset;
    const isFree = tool.isReading || source.isFree || source.freeTools.includes(tool.name);
    const symbol = isFree ? colored("green", "✓", isColor) : colored("yellow", "?", isColor);
    const title = toolTitle(source.name, tool.name);
    const right = isFree ? "" : colored("yellow", "asks first", isColor);
    const shownTitle = isPointed ? colored("bold", title, isColor) : title;
    const text = spreadText(`   ${symbol} ${shownTitle}`, right, width - MARGIN_TEXT.length - 1);
    return { track: "┃", text, isPointed };
  });
  const restCount = tools.length - from - rows.length;
  return [...rows, { track: "┃", text: restCount > 0 ? colored("dim", `     ${restCount} more`, isColor) : "" }];
}

/** Keeps the row with the pointer, or the one at work, in sight. */
function fittingRows(rows: readonly Row[], room: number, isColor: boolean): readonly Row[] {
  if (rows.length <= room) return rows;
  const pointed = rows.findIndex((row) => row.isPointed);
  const target = pointed >= 0 ? pointed : rows.findLastIndex((row) => row.isActive);
  const from = Math.max(0, Math.min(target - room + 4, rows.length - room));
  const shown = rows.slice(from, from + room);
  const hiddenCount = rows.slice(from + room - 1).filter((row) => row.source).length;
  if (hiddenCount === 0) return shown;
  return [...shown.slice(0, -1), { track: "┊", text: colored("dim", `  ${hiddenCount} more`, isColor) }];
}

/** What the owner can do here, the end of the line. */
function drawTail({ focus, sources }: ToolPanelView, { width, isColor }: PanelOptions): Row[] {
  const dim = (text: string) => colored("dim", text, isColor);
  if (!focus)
    return [
      { track: "┊", text: "" },
      { track: "╰", text: dim(" /tools  add, sign in, switch off") },
    ];
  const textWidth = width - MARGIN_TEXT.length - 4;
  if (focus.inputText !== null) {
    const typedText = focus.inputText.replace(/\s+/g, " ");
    const overflow = Math.max(0, Bun.stringWidth(typedText) - textWidth + 3);
    const helpText = focus.noticeText ?? "Paste an address, a command or the JSON from the service's page.";
    const helpColor = focus.noticeText ? "yellow" : "dim";
    return [
      { track: "┊", text: "" },
      { track: "┠", text: `${colored("cyan", "━━+", isColor)} ${colored("bold", "Add a service", isColor)}` },
      { track: "┊", text: `  ${colored("cyan", "❯", isColor)} ${Bun.sliceAnsi(typedText, overflow)}█` },
      ...wrapText(cleanText(helpText), textWidth, NOTICE_LINES).map(
        (line) => ({ track: "┊", text: `  ${colored(helpColor, line, isColor)}` }) as const,
      ),
      { track: "╰", text: dim("  enter add   esc back") },
    ];
  }
  const source = sources.find(({ name }) => name === focus.source);
  const detailText = focus.noticeText ?? (source?.state === "failed" ? source.detail : "");
  const detailLines = detailText ? wrapText(cleanText(detailText), textWidth, NOTICE_LINES) : [];
  const hints =
    focus.toolOffset === null
      ? [enterHint(source), "a add   c copy from OpenCode", "esc back"]
      : ["space asks first or not", "esc back"];
  return [
    { track: "┊", text: "" },
    ...(source && focus.toolOffset === null
      ? [{ track: "┊", text: dim(`  ${cleanText(source.place)}`) } as const]
      : []),
    ...detailLines.map((line) => ({ track: "┊", text: `  ${colored("yellow", line, isColor)}` }) as const),
    ...hints.map((hint, index) => ({ track: index === hints.length - 1 ? "╰" : "┊", text: dim(`  ${hint}`) }) as const),
  ];
}

function enterHint(source: SourceView | undefined): string {
  if (!source) return "";
  const enterText = { ready: "open", "sign-in": "sign in", failed: "try again" }[source.state];
  return `enter ${enterText}   space ${source.isOn ? "off" : "on"}   x remove`;
}

/** The question before a tool acts in the owner's name, right above the message box. */
export function drawToolRequest({ source, tool, input }: ToolRequest, { width, isColor }: PanelOptions): string[] {
  const edgeText = colored("yellow", "┃", isColor);
  const fieldLines = Object.entries(input).flatMap(([key, field]) => {
    const fieldText = typeof field === "string" ? field : (JSON.stringify(field) ?? "");
    const label = `${cleanText(key).replaceAll("_", " ")}  `;
    return wrapText(cleanText(fieldText), width - 6 - label.length, REQUEST_FIELD_LINES).map((line, index) => {
      const labelText = index === 0 ? colored("dim", label, isColor) : " ".repeat(label.length);
      return ` ${edgeText}  ${labelText}${line}`;
    });
  });
  const hiddenCount = fieldLines.length - REQUEST_ROWS;
  const title = `${sourceTitle(source)}: ${toolTitle(source, tool)}`;
  const keys = `enter yes, once    t always this    s always ${sourceTitle(source)}    esc no`;
  return [
    "",
    ` ${colored("yellow", "▲", isColor)}  ${colored("bold", `May I? ${title}`, isColor)}`,
    ...fieldLines.slice(0, REQUEST_ROWS),
    ...(hiddenCount > 0 ? [` ${edgeText}  ${colored("yellow", `${hiddenCount} more lines`, isColor)}`] : []),
    ` ${colored("yellow", "╰", isColor)}  ${colored("cyan", clipText(keys, width - 5), isColor)}`,
  ];
}
