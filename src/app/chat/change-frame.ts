import type { ChangedFile, ChangedLine, ChangeSet } from "#src/app/chat/change-set.ts";
import type { RuleFinding, RuleReport } from "#src/app/chat/rule-check.ts";
import { type Color, cleanText, clipText, colored, frameWidth, spreadText, wrapText } from "#src/app/live/run-frame.ts";

/**
 * The changes view: every changed file is a stop on the line, and the line ends
 * at the rules. Beside it is the code of the chosen file, with each broken rule
 * written under the line that breaks it.
 */
export interface ChangeFrameOptions {
  readonly width: number;
  readonly height: number;
  readonly isColor: boolean;
  readonly beat: number;
  /** Which file is open, as an offset in the list. */
  readonly fileOffset: number;
  /** The first code row shown. */
  readonly rowOffset: number;
}

/** From this width on, files and code are side by side. */
const SPLIT_WIDTH = 100;
const LIST_WIDTH = 38;
const NUMBER_WIDTH = 4;
const BEAT_SYMBOLS = ["◐", "◓", "◑", "◒"] as const;
const CODE_WIDTH_LIMIT = 220;
const RULE_LINES = 3;

export function drawChanges(changes: ChangeSet, report: RuleReport, options: ChangeFrameOptions): string[] {
  const { isColor } = options;
  const isSplit = options.width >= SPLIT_WIDTH;
  const width = isSplit ? Math.min(options.width - 1, CODE_WIDTH_LIMIT) : frameWidth(options.width);
  const file = changes.files[options.fileOffset];
  const addedTotal = changes.files.reduce((sum, changed) => sum + changed.addedCount, 0);
  const removedTotal = changes.files.reduce((sum, changed) => sum + changed.removedCount, 0);
  const name = `${colored("cyan", "━━━●", isColor)}  ${colored("bold", "Changes", isColor)}`;
  const countText = `${changes.files.length} ${changes.files.length === 1 ? "file" : "files"}  ${countsText(addedTotal, removedTotal, isColor)}`;
  const headLines = [
    "",
    spreadText(` ${name}  ${colored("dim", cleanText(changes.title), isColor)}`, countText, width),
    "",
  ];
  const hintText = "↑ ↓ file    space page    n next problem    esc back";
  const tailLines = ["", ` ${colored("dim", clipText(hintText, width - 2), isColor)}`];
  const height = Math.max(6, options.height - headLines.length - tailLines.length - 1);
  if (!file) return [...headLines, " No file is changed yet.", ...tailLines];

  const ruleLines = drawRuleStop(report, options.beat, isSplit ? LIST_WIDTH : width, isColor);
  if (!isSplit) {
    const listHeight = Math.min(changes.files.length, Math.max(2, Math.floor(height / 4)));
    const listLines = drawFiles(changes, report, { ...options, width, height: listHeight });
    const codeHeight = height - listLines.length - ruleLines.length - 1;
    const codeLines = drawCode(file, findingsOf(report, file), { ...options, width, height: codeHeight });
    return [...headLines, ...listLines, ...ruleLines, "", ...codeLines, ...tailLines];
  }
  const listLines = drawFiles(changes, report, { ...options, width: LIST_WIDTH, height: height - ruleLines.length });
  const leftLines = [...listLines, ...ruleLines];
  const codeWidth = width - LIST_WIDTH - 3;
  const rightLines = drawCode(file, findingsOf(report, file), { ...options, width: codeWidth, height });
  const borderText = colored("dim", "│", isColor);
  const bodyLines = Array.from({ length: Math.max(leftLines.length, rightLines.length) }, (_, row) => {
    return `${spreadText(leftLines[row] ?? "", "", LIST_WIDTH)} ${borderText} ${rightLines[row] ?? ""}`;
  });
  return [...headLines, ...bodyLines, ...tailLines];
}

type BoxOptions = ChangeFrameOptions;

function drawFiles(changes: ChangeSet, report: RuleReport, options: BoxOptions): string[] {
  const { width, height, isColor } = options;
  const from = Math.max(0, Math.min(options.fileOffset - Math.floor(height / 2), changes.files.length - height));
  return changes.files.slice(from, from + height).map((file, index) => {
    const isCurrent = from + index === options.fileOffset;
    const counts = countsText(file.addedCount, file.removedCount, isColor);
    const pathWidth = width - Bun.stringWidth(counts) - 9;
    const path = shortPath(cleanText(file.path), pathWidth);
    const pathText = isCurrent ? colored("bold", path, isColor) : path;
    const pointerText = isCurrent ? colored("cyan", "❯", isColor) : " ";
    const symbol = ruleSymbol(report, file, isColor);
    return spreadText(` ${colored("cyan", "┣", isColor)} ${symbol} ${pointerText} ${pathText}`, counts, width);
  });
}

function ruleSymbol(report: RuleReport, file: ChangedFile, isColor: boolean): string {
  if (report.state !== "checked") return colored("dim", "○", isColor);
  return findingsOf(report, file).length > 0 ? colored("yellow", "!", isColor) : colored("green", "✓", isColor);
}

function drawRuleStop(report: RuleReport, beat: number, width: number, isColor: boolean): string[] {
  const stop = (color: Color, symbol: string, text: string) => {
    const [firstText = "", ...restTexts] = wrapText(text, width - 5, RULE_LINES);
    return [` ${colored(color, symbol, isColor)}  ${firstText}`, ...restTexts.map((rest) => `    ${rest}`)];
  };
  switch (report.state) {
    case "checking":
      return stop("cyan", BEAT_SYMBOLS[beat % BEAT_SYMBOLS.length] ?? "◐", "Checking Conductor's rules");
    case "failed":
      return stop("red", "◎", `Not checked: ${report.reason}`);
    case "checked": {
      const count = report.findings.length;
      if (count === 0) return stop("green", "◉", "Follows Conductor's rules");
      return stop(
        "yellow",
        "◎",
        `${count} rule ${count === 1 ? "problem" : "problems"}; Conductor sends ${count === 1 ? "it" : "them"} back`,
      );
    }
  }
}

function findingsOf(report: RuleReport, file: ChangedFile): readonly RuleFinding[] {
  return report.state === "checked" ? report.findings.filter((finding) => finding.file === file.path) : [];
}

function countsText(addedCount: number, removedCount: number, isColor: boolean): string {
  const addedText = colored("green", `+${addedCount}`, isColor);
  return removedCount > 0 ? `${addedText} ${colored("red", `−${removedCount}`, isColor)}` : addedText;
}

/** The to of a path says more than its from. */
function shortPath(path: string, width: number): string {
  if (Bun.stringWidth(path) <= width) return path;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const pathTail = path.slice(-(Math.max(2, width) - 1));
  return Bun.stringWidth(name) + 2 > width ? clipText(name, width) : `…${pathTail}`;
}

function drawCode(file: ChangedFile, findings: readonly RuleFinding[], options: BoxOptions): string[] {
  const { width, height, isColor } = options;
  const kindText = { added: "new file", changed: "", deleted: "deleted" }[file.kind];
  const pathText = colored("bold", shortPath(cleanText(file.path), width - 12), isColor);
  const rows = codeRows(file, findings, { width, isColor });
  const rowHeight = height - 2;
  const from = Math.max(0, Math.min(options.rowOffset, rows.length - rowHeight));
  const shownRows = rows.slice(from, from + rowHeight);
  const to = from + shownRows.length;
  const placeText = rows.length > rowHeight ? `${Math.round((to / rows.length) * 100)}%` : "";
  const rightText = colored("dim", [kindText, placeText].filter(Boolean).join("  "), isColor);
  return [spreadText(pathText, rightText, width), "", ...shownRows];
}

/** Every row of one file's change. A broken rule takes rows of its own under its line. */
export function codeRows(
  file: ChangedFile,
  findings: readonly RuleFinding[],
  options: { readonly width: number; readonly isColor: boolean },
): string[] {
  const { width, isColor } = options;
  if (file.isBinary) return [colored("dim", "Not text, so there is nothing to show.", isColor)];
  if (file.lines.length === 0) return [colored("dim", "An empty file.", isColor)];
  const shownNumbers = new Set(file.lines.filter((line) => line.kind !== "removed").map((line) => line.number));
  const hiddenFindings = findings.filter((finding) => !shownNumbers.has(finding.line));
  const pairs = pairLines(file.lines);
  return [
    ...hiddenFindings.flatMap((finding) => findingRows(finding, options, `line ${finding.line}: `)),
    ...file.lines.flatMap((line) => {
      if (line.kind === "gap") return [colored("dim", `${" ".repeat(NUMBER_WIDTH)} ┄┄┄`, isColor)];
      const row = codeRow(line, pairs.get(line) ?? null, { width, isColor });
      if (line.kind === "removed") return [row];
      const lineFindings = findings.filter((finding) => finding.line === line.number);
      return [row, ...lineFindings.flatMap((finding) => findingRows(finding, options, ""))];
    }),
  ];
}

function findingRows(
  finding: RuleFinding,
  { width, isColor }: { readonly width: number; readonly isColor: boolean },
  prefix: string,
): string[] {
  const indentText = " ".repeat(NUMBER_WIDTH + 1);
  const lines = wrapText(`${prefix}${cleanText(finding.message)}`, width - NUMBER_WIDTH - 6, RULE_LINES);
  return lines.map((text, index) => {
    const symbol = index === 0 ? "╰ !" : "   ";
    return `${indentText}${colored("yellow", `${symbol} ${text}`, isColor)}`;
  });
}

function codeRow(
  line: ChangedLine,
  partnerLine: ChangedLine | null,
  { width, isColor }: { readonly width: number; readonly isColor: boolean },
): string {
  // A removed line has no place in the new file; its old number would only break the count.
  const placeText = line.kind === "removed" ? "" : String(line.number);
  const numberText = colored("dim", placeText.padStart(NUMBER_WIDTH), isColor);
  const symbol = { added: "+", removed: "−", same: " ", gap: " " }[line.kind];
  const codeWidth = width - NUMBER_WIDTH - 3;
  const code = clipText(codeText(line.text), codeWidth);
  if (line.kind === "same" || line.kind === "gap") return `${numberText}   ${code}`;
  const isAdded = line.kind === "added";
  const bandColor = isAdded ? "addedBand" : "removedBand";
  const wordColor = isAdded ? "addedWordBand" : "removedWordBand";
  const [from, to] = partnerLine ? changedRange(code, clipText(codeText(partnerLine.text), codeWidth)) : [0, 0];
  const paddingText = " ".repeat(Math.max(0, codeWidth - Bun.stringWidth(code)));
  const codeTexts = [
    colored(bandColor, `${symbol} ${code.slice(0, from)}`, isColor),
    colored(wordColor, code.slice(from, to), isColor),
    colored(bandColor, `${code.slice(to)}${isColor ? paddingText : ""}`, isColor),
  ];
  return `${numberText} ${codeTexts.join("")}`;
}

/** Code keeps its spaces, but nothing in it may control the terminal. */
function codeText(text: string): string {
  return Bun.stripANSI(text.replaceAll("\t", "  ")).replace(/[\p{Cc}\p{Cf}]/gu, "");
}

/** A removed line and the added line that took its place. */
function pairLines(lines: readonly ChangedLine[]): ReadonlyMap<ChangedLine, ChangedLine> {
  const pairs = new Map<ChangedLine, ChangedLine>();
  let index = 0;
  while (index < lines.length) {
    const removedLines = takeKind(lines, index, "removed");
    const addedLines = takeKind(lines, index + removedLines.length, "added");
    // Only equal blocks line up; pairing others would mark words that have nothing in common.
    if (removedLines.length === addedLines.length) {
      for (const [offset, removedLine] of removedLines.entries()) {
        const addedLine = addedLines[offset];
        if (!addedLine) continue;
        pairs.set(removedLine, addedLine);
        pairs.set(addedLine, removedLine);
      }
    }
    index += Math.max(1, removedLines.length + addedLines.length);
  }
  return pairs;
}

function takeKind(lines: readonly ChangedLine[], from: number, kind: ChangedLine["kind"]): readonly ChangedLine[] {
  const to = lines.findIndex((line, index) => index >= from && line.kind !== kind);
  return lines.slice(from, to < 0 ? lines.length : to);
}

/** The part of `text` that differs from `other`, or nothing when most of the line does. */
function changedRange(text: string, other: string): readonly [number, number] {
  const limit = Math.min(text.length, other.length);
  let from = 0;
  while (from < limit && text[from] === other[from]) from++;
  let tail = 0;
  while (tail < limit - from && text.at(-1 - tail) === other.at(-1 - tail)) tail++;
  const sharedCount = text.slice(0, from).trim().length + tail;
  return sharedCount * 3 < text.trim().length ? [0, 0] : [from, text.length - tail];
}

/** Where the next broken rule after a row is, so one key walks through them all. */
export function nextFindingRow(rows: readonly string[], rowOffset: number): number | null {
  const next = rows.findIndex((row, index) => index > rowOffset + 1 && row.includes("╰ !"));
  return next < 0 ? null : Math.max(0, next - 1);
}
