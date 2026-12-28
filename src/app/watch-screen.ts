import { colored } from "#src/app/output.ts";
import type { CheckDiagnostic, CheckScope } from "#src/capabilities/enforcement/index.ts";

export interface WatchView {
  readonly project: string;
  readonly scope: CheckScope | null;
  readonly findings: readonly CheckDiagnostic[];
  /** When each finding was first seen, by its key. */
  readonly firstSeen: ReadonlyMap<string, number>;
  readonly fixedCount: number;
  /** The whole project is still being judged; what is shown is about the files just saved. */
  readonly isPending: boolean;
  readonly answerMs: number;
  readonly now: number;
}

export interface ScreenSize {
  readonly width: number;
  readonly height: number;
  readonly isColor: boolean;
}

/** The same finding keeps its key when lines above it come or go. */
export function findingKey({ ruleId, file, message }: CheckDiagnostic): string {
  return `${ruleId} ${file} ${message}`;
}

function agoText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`;
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + word.length + 1 > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return [...lines, line];
}

function appOf(finding: CheckDiagnostic, folders: readonly string[]): string {
  const inside = folders.filter((folder) => folder !== "." && finding.file.startsWith(`${folder}/`));
  return inside.toSorted((a, b) => b.length - a.length)[0] ?? ".";
}

function appLines({ scope, findings }: WatchView, isColor: boolean): string[] {
  if (!scope) return [];
  const folders = scope.apps.map((app) => app.folder);
  const counts = Map.groupBy(findings, (finding) => appOf(finding, folders));
  const width = Math.max(...folders.map((folder) => folder.length), 6) + 3;
  return scope.apps.map(({ folder, fileCount }) => {
    const count = counts.get(folder)?.length ?? 0;
    const mark = count === 0 ? colored("green", "✓", isColor) : colored("red", "✗", isColor);
    const text = count === 0 ? "fine" : `${count} ${count === 1 ? "finding" : "findings"}`;
    const name = folder === "." ? "(top)" : folder;
    return `  ${mark} ${name.padEnd(width)}${text.padEnd(14)}${colored("dim", `${fileCount} files`, isColor)}`;
  });
}

/** Newest first: what was just written is what its writer can still mend at once. */
export function drawWatch(view: WatchView, size: ScreenSize): string[] {
  const { isColor, width, height } = size;
  const state = view.isPending ? "judging the rest" : `answered in ${(view.answerMs / 1000).toFixed(1)} s`;
  const head = [
    "",
    `  ${colored("bold", view.project, isColor)}  ${colored("dim", state, isColor)}`,
    "",
    ...appLines(view, isColor),
    "",
  ];
  const seenAt = (finding: CheckDiagnostic) => view.firstSeen.get(findingKey(finding)) ?? view.now;
  const blocks = view.findings
    .toSorted((a, b) => seenAt(b) - seenAt(a))
    .map((finding) => [
      `  ${colored("bold", `${finding.file}:${finding.line}`, isColor)}  ${colored("dim", `${finding.ruleId}  ${agoText(view.now - seenAt(finding))}`, isColor)}`,
      ...wrap(finding.message, width - 6).map((line) => `     ${line}`),
      ...(finding.code ? [`     ${colored("dim", finding.code.trim().slice(0, width - 6), isColor)}`] : []),
      ...wrap(`Fix: ${finding.fixRecipe}`, width - 6).map((line) => `     ${colored("yellow", line, isColor)}`),
      "",
    ]);
  const others = view.scope?.notChecked.map((entry) => `${entry.fileCount} ${entry.language}`).join(", ");
  const tail = [
    ...(view.fixedCount > 0 ? [`  ${colored("green", `Fixed since this began: ${view.fixedCount}`, isColor)}`] : []),
    ...(others ? [`  ${colored("dim", `Not checked: ${others}`, isColor)}`] : []),
  ];
  const room = height - head.length - tail.length - 2;
  const shown: string[] = [];
  let shownCount = 0;
  for (const block of blocks) {
    if (shownCount > 0 && shown.length + block.length > room) break;
    shown.push(...block);
    shownCount += 1;
  }
  const restCount = blocks.length - shownCount;
  const rest = restCount > 0 ? [`  ${colored("dim", `${restCount} more`, isColor)}`] : [];
  const calm =
    blocks.length === 0 && !view.isPending
      ? [`  ${colored("green", "Everything follows the rules.", isColor)}`, ""]
      : [];
  return [...head, ...calm, ...shown.slice(0, Math.max(4, room)), ...rest, ...tail];
}
