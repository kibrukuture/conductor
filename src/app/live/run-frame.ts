import type { IdeaSnapshot, RunSnapshot, StepLine } from "#src/app/live/run-snapshot.ts";

/**
 * Draws work as a train line: it leaves at the order, stops at every step and
 * ends at the merge. Work that was sent back leaves the line on a loop and
 * joins it again. It reads nothing and changes nothing.
 */

export interface FrameOptions {
  readonly width: number;
  readonly height: number;
  readonly isColor: boolean;
  /** Counts the redraws, so a running step visibly moves. */
  readonly beat: number;
  readonly hint: string;
}

const COLOR_CODES = {
  green: 32,
  yellow: 33,
  red: 31,
  dim: 2,
  bold: 1,
  marked: 7,
  cyan: 36,
  magenta: 35,
  blue: 34,
  // Bands behind changed code. Each sets its own letter colour, so it reads on a light terminal too.
  addedBand: "38;5;255;48;5;22",
  addedWordBand: "1;38;5;255;48;5;28",
  removedBand: "38;5;255;48;5;52",
  removedWordBand: "1;38;5;255;48;5;88",
} as const;
export type Color = keyof typeof COLOR_CODES;

/** Every order has its own line colour, as on a metro map. */
const LINE_COLORS = ["cyan", "magenta", "blue"] as const satisfies readonly Color[];
const BEAT_SYMBOLS = ["◐", "◓", "◑", "◒"] as const;

const MAX_WIDTH = 96;
const MIN_WIDTH = 40;
const CHANGED_LIMIT = 8;
const GOAL_LIMIT = 3;
const REFUSAL_LIMIT = 12;
const LABEL_WIDTH = 7;
/** How many steps a crowded line still names after the active one. */
const NEXT_LIMIT = 2;

export interface LineOptions {
  readonly width: number;
  readonly isColor: boolean;
  readonly beat: number;
  readonly base: string;
  readonly lineColor: Color;
}

export function frameWidth(columns: number): number {
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, columns - 1));
}

export function drawFrame(snapshot: RunSnapshot, options: FrameOptions): string[] {
  const { isColor } = options;
  const width = frameWidth(options.width);
  const name = `${colored("cyan", "━━━●", isColor)}  ${colored("bold", "Conductor", isColor)}`;
  const projectText = colored("dim", `${cleanText(snapshot.project)}  ${cleanText(snapshot.base)}`, isColor);
  const headLines = ["", spreadText(` ${name}`, projectText, width), ""];
  const hint = clipText(options.hint, width - 1);
  const tailLines = hint ? ["", ` ${colored("dim", hint, isColor)}`] : [""];
  const height = options.height - headLines.length - tailLines.length - 1;
  const bodyLines =
    snapshot.ideas.length > 0 ? drawIdeas(snapshot, { ...options, width, height }) : [" Nothing is being built here."];
  return [...headLines, ...bodyLines, ...tailLines].slice(0, Math.max(1, options.height - 1));
}

/** The order being worked on in full, and one line for each of the others. */
export function drawIdeas(snapshot: RunSnapshot, options: Omit<FrameOptions, "hint">): string[] {
  const { isColor, width } = options;
  const activeOffset = snapshot.ideas.findIndex((idea) => !isEnded(idea));
  const shownOffset = activeOffset < 0 ? snapshot.ideas.length - 1 : activeOffset;
  const height = options.height - (snapshot.ideas.length - 1);
  return snapshot.ideas.flatMap((idea, offset) => {
    const lineOptions = { width, isColor, beat: options.beat, base: snapshot.base, lineColor: lineColorAt(offset) };
    return offset === shownOffset ? drawIdea(idea, height, lineOptions) : [shortIdeaLine(idea, lineOptions)];
  });
}

export function lineColorAt(offset: number): Color {
  return LINE_COLORS[offset % LINE_COLORS.length] ?? "cyan";
}

export function shortIdeaLine(snapshot: IdeaSnapshot, options: LineOptions): string {
  return ideaLine(snapshot, placeText(snapshot), options);
}

export function isEnded(snapshot: IdeaSnapshot): boolean {
  return snapshot.state === "merged" || snapshot.state === "cancelled";
}

/** Where an order is, in a word or two. */
export function placeText(snapshot: IdeaSnapshot): string {
  const { state, steps } = snapshot;
  if (state === "merged" || state === "cancelled" || state === "planning") return state;
  if (state === "finishing") return "merging";
  const doneCount = steps.filter((step) => step.state === "done").length;
  const isStarted = doneCount > 0 || steps.some(isActive);
  return isStarted ? `step ${Math.min(doneCount + 1, steps.length)} of ${steps.length}` : "waiting for its turn";
}

function ideaLine(snapshot: IdeaSnapshot, rightText: string, options: LineOptions): string {
  const color = snapshot.state === "merged" ? "green" : options.lineColor;
  const titleText = colored("bold", cleanText(snapshot.title), options.isColor);
  const symbol = colored(color, "●", options.isColor);
  return spreadText(` ${symbol}  ${titleText}`, colored("dim", rightText, options.isColor), options.width);
}

/** The most open drawing that fits the height. */
export function drawIdea(snapshot: IdeaSnapshot, height: number, options: LineOptions): string[] {
  const summaryLines = drawSummary(snapshot, options);
  const firstLine = ideaLine(snapshot, durationText(snapshot.elapsedMs), options);
  const limit = height - summaryLines.length - 1;
  const drafts = [
    drawLine(snapshot, options, { isOpen: true, isShort: false }),
    drawLine(snapshot, options, { isOpen: false, isShort: false }),
    drawLine(snapshot, options, { isOpen: false, isShort: true }),
  ];
  const lines = drafts.find((draft) => draft.length <= limit) ?? drafts.at(-1) ?? [];
  return [firstLine, ...lines.slice(0, Math.max(3, limit)), ...summaryLines];
}

interface Spacing {
  /** An empty piece of track between two stops. */
  readonly isOpen: boolean;
  /** Finished stops share one line, and only the next few are named. */
  readonly isShort: boolean;
}

function drawLine(snapshot: IdeaSnapshot, options: LineOptions, spacing: Spacing): string[] {
  const { isColor, lineColor } = options;
  const trackText = colored(lineColor, "┃", isColor);
  const nextText = colored("dim", "┊", isColor);
  const nowLine = snapshot.now ? [` ${trackText}    ${clipText(cleanText(snapshot.now), options.width - 7)}`] : [];
  const lines: string[] = [];
  const addTrackLine = (text: string) => {
    if (spacing.isOpen) lines.push(` ${text}`);
  };
  if (snapshot.steps.length === 0 && snapshot.state === "planning") {
    return [` ${trackText}`, ` ${colored(lineColor, beatSymbol(options.beat), isColor)}  Planning`, ...nowLine].slice(
      spacing.isOpen ? 0 : 1,
    );
  }
  const doneSteps = snapshot.steps.filter((step) => step.state === "done");
  const waitingSteps = snapshot.steps.filter((step) => step.state === "waiting");
  const isNowAtStep = snapshot.steps.some((step) => isActive(step));
  if (spacing.isShort && doneSteps.length > 0) {
    const doneText = `${doneSteps.length} ${doneSteps.length === 1 ? "step" : "steps"} done`;
    lines.push(` ${colored(lineColor, "┣", isColor)} ${colored("green", "✓", isColor)}  ${doneText}`);
  }
  for (const step of snapshot.steps) {
    const isDone = step.state === "done";
    if (spacing.isShort && (isDone || waitingSteps.indexOf(step) >= NEXT_LIMIT)) continue;
    addTrackLine(step.state === "waiting" ? nextText : trackText);
    lines.push(drawStop(step, options));
    if (!spacing.isShort) lines.push(...drawLoop(step, options));
    if (isActive(step)) lines.push(...nowLine);
  }
  const hiddenCount = waitingSteps.length - NEXT_LIMIT;
  if (spacing.isShort && hiddenCount > 0) {
    lines.push(` ${nextText}    ${colored("dim", `${hiddenCount} more to go`, isColor)}`);
  }
  addTrackLine(snapshot.state === "merged" || snapshot.state === "finishing" ? trackText : nextText);
  lines.push(lastStop(snapshot, options));
  const lastEvent = snapshot.events.at(-1);
  if (lastEvent?.kind === "bad" && snapshot.state !== "merged") {
    lines.push(` ${colored("yellow", `!  ${clipText(cleanText(lastEvent.text), options.width - 5)}`, isColor)}`);
  }
  if (!isNowAtStep) lines.push(...(snapshot.state === "merged" ? [] : nowLine.map((line) => line.replace("┃", " "))));
  return lines;
}

function isActive(stepLine: StepLine): boolean {
  return stepLine.state !== "done" && stepLine.state !== "waiting" && stepLine.state !== "dropped";
}

function drawStop(stepLine: StepLine, options: LineOptions): string {
  const { width, isColor, lineColor } = options;
  const title = cleanText(stepLine.title);
  const timeText = stepLine.workedMs > 0 ? durationText(stepLine.workedMs) : "";
  const stopLine = (symbol: string, text: string, right: string) =>
    spreadText(` ${colored(lineColor, "┣", isColor)} ${symbol}  ${text}`, right, width);
  switch (stepLine.state) {
    case "done":
      return stopLine(colored("green", "✓", isColor), title, colored("dim", timeText, isColor));
    case "waiting":
      return spreadText(` ${colored("dim", `┊ ○  ${title}`, isColor)}`, "", width).trimEnd();
    case "dropped":
      return stopLine(colored("dim", "–", isColor), colored("dim", title, isColor), colored("dim", "dropped", isColor));
    case "stuck":
      return stopLine(colored("red", "!", isColor), colored("bold", title, isColor), colored("red", "stuck", isColor));
    case "fixing":
    case "checking":
    case "coding": {
      const color = stepLine.state === "fixing" ? "yellow" : lineColor;
      const symbol = colored(color, beatSymbol(options.beat), isColor);
      const label = { fixing: "fixing", checking: "checking", coding: "building" }[stepLine.state];
      const rightText = colored(color, `${label}  ${timeText}`.trimEnd(), isColor);
      return stopLine(symbol, colored("bold", title, isColor), rightText);
    }
  }
}

/** The loop a step took when a check sent it back. */
function drawLoop(stepLine: StepLine, { width, isColor, lineColor }: LineOptions): string[] {
  const reason = stepLine.fixes.at(-1);
  if (!reason) return [];
  const trackText = colored(lineColor, "┃", isColor);
  const loopLine = (text: string) => ` ${trackText} ${colored("yellow", `│  ${clipText(text, width - 7)}`, isColor)}`;
  const count = stepLine.fixes.length;
  const countText = count === 1 ? "Sent back" : `Sent back ${count} times, last`;
  const lines = [` ${trackText}${colored("yellow", "╲", isColor)}`, loopLine(`${countText}: ${cleanText(reason)}`)];
  if (stepLine.state === "done") lines.push(loopLine("Fixed, and all checks passed"));
  return [...lines, ` ${trackText}${colored("yellow", "╱", isColor)}`];
}

function lastStop(snapshot: IdeaSnapshot, options: LineOptions): string {
  const { isColor, lineColor } = options;
  const base = cleanText(options.base);
  if (snapshot.state === "merged") {
    return ` ${colored("green", "◉", isColor)}  ${colored("bold", `Merged into ${base}`, isColor)}`;
  }
  if (snapshot.refusal) return ` ${colored("red", "◎  Not done", isColor)}`;
  if (snapshot.state === "cancelled") return ` ${colored("red", "◎  Cancelled", isColor)}`;
  if (snapshot.state !== "finishing") return ` ${colored("dim", `◎  Merge into ${base}`, isColor)}`;
  const symbol = colored(lineColor, beatSymbol(options.beat), isColor);
  return ` ${symbol}  ${colored("bold", `Merge into ${base}`, isColor)}`;
}

function beatSymbol(beat: number): string {
  return BEAT_SYMBOLS[beat % BEAT_SYMBOLS.length] ?? BEAT_SYMBOLS[0];
}

function drawSummary(snapshot: IdeaSnapshot, options: LineOptions): string[] {
  const { summary, refusal } = snapshot;
  if (refusal)
    return ["", ...wrapText(cleanText(refusal), options.width - 5, REFUSAL_LIMIT).map((text) => `    ${text}`)];
  if (!summary) return [];
  const { changedPaths, checkCount } = summary;
  const textWidth = options.width - LABEL_WIDTH - 5;
  const fixCount = snapshot.steps.reduce((sum, step) => sum + step.fixes.length, 0);
  const checkText = `${checkCount} step ${checkCount === 1 ? "check" : "checks"} passed, and the whole project follows the rules`;
  const goalLines = wrapText(cleanText(summary.goal), options.width - 5, GOAL_LIMIT);
  const pathLines = changedPaths.slice(0, CHANGED_LIMIT).map((path) => cleanText(path));
  const restCount = changedPaths.length - pathLines.length;
  if (restCount > 0) pathLines.push(`and ${restCount} more`);
  const factLine = (label: string, text: string) =>
    `    ${colored("dim", label.padEnd(LABEL_WIDTH), options.isColor)} ${clipText(text, textWidth)}`;
  return [
    "",
    ...goalLines.map((text) => `    ${text}`),
    "",
    factLine("Checks", checkText),
    factLine("Fixes", fixCount === 0 ? "none needed" : `${fixCount}, all solved without you`),
    ...pathLines.map((text, offset) => factLine(offset === 0 ? "Files" : "", text)),
  ];
}

/** The whole line in one row: where it is, at a glance. */
export function drawRail(
  snapshot: IdeaSnapshot,
  options: { width: number; isColor: boolean; lineColor?: Color },
): string {
  const { isColor, width } = options;
  const lineColor = options.lineColor ?? "cyan";
  const stops = Math.max(1, snapshot.steps.length);
  const doneCount = snapshot.steps.filter((step) => step.state === "done").length;
  const trackWidth = Math.max(stops, width - 1);
  const doneWidth = snapshot.state === "merged" ? trackWidth : Math.round((trackWidth * doneCount) / stops);
  if (snapshot.state === "merged") return colored("green", `${"━".repeat(trackWidth)}◉`, isColor);
  const aheadText = `${"┄".repeat(Math.max(0, trackWidth - doneWidth - 1))}◎`;
  return `${colored(lineColor, `${"━".repeat(doneWidth)}●`, isColor)}${colored("dim", aheadText, isColor)}`;
}

export function colored(color: Color, text: string, isColor: boolean): string {
  return isColor && text ? `\u001b[${COLOR_CODES[color]}m${text}\u001b[0m` : text;
}

/** One text at the left, one at the right. The left one is cut so the right one always fits. */
export function spreadText(left: string, right: string, width: number): string {
  const rightWidth = Bun.stringWidth(right);
  const leftText = clipText(left, width - rightWidth - (right ? 2 : 0));
  return `${leftText}${" ".repeat(Math.max(0, width - Bun.stringWidth(leftText) - rightWidth))}${right}`;
}

/** Titles and commands come from the agent: nothing in them may control the terminal. */
export function cleanText(text: string): string {
  return Bun.stripANSI(text)
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function clipText(text: string, width: number): string {
  return Bun.stringWidth(text) <= width ? text : `${Bun.sliceAnsi(text, 0, width - 1)}…`;
}

/** Breaks at words. What does not fit in `limit` lines ends in an ellipsis. */
export function wrapText(text: string, width: number, limit: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const nextLine = line ? `${line} ${word}` : word;
    if (line && Bun.stringWidth(nextLine) > width) {
      lines.push(line);
      line = word;
    } else line = nextLine;
  }
  lines.push(line);
  if (lines.length <= limit) return lines;
  return [...lines.slice(0, limit - 1), clipText(lines.slice(limit - 1).join(" "), width)];
}

export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) return `${seconds}s`;
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}
