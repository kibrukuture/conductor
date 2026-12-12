import type { AnswerState, AnswerStep } from "#src/app/answer/answer-state.ts";
import { cleanText, clipText, colored, wrapText } from "#src/app/live/run-frame.ts";
import type { TodoItem } from "#src/runtime/runtime/types.ts";

interface AnswerOptions {
  readonly width: number;
  readonly isColor: boolean;
  /** The turning symbol of this moment. */
  readonly beatSymbol: string;
}

const STEP_LIMIT = 8;
const NOTE_LINES = 3;
/** The end of the thinking is what it thinks now. */
const THOUGHT_LINES = 6;
const THOUGHT_LIMIT = 4_000;

/** The thinking, the steps and the plan behind an answer, in grey so the answer itself stands out. */
export function drawAnswerState(answerState: AnswerState, options: AnswerOptions): string[] {
  const { isColor } = options;
  const steps = answerState.steps.filter((step) => step.text);
  const earlierCount = Math.max(0, steps.length - STEP_LIMIT);
  const earlierLines = earlierCount > 0 ? [` ${colored("dim", `┊  ${earlierCount} earlier steps`, isColor)}`] : [];
  return [
    ...earlierLines,
    ...steps.slice(earlierCount).flatMap((step) => drawStep(step, options)),
    ...answerState.todoItems.map((item) => drawTodo(item, options)),
    ...drawThought(answerState.thoughtText, options),
  ];
}

function drawStep({ text, state }: AnswerStep, { width, isColor, beatSymbol }: AnswerOptions): string[] {
  if (state === "note") return drawGrey(text, NOTE_LINES, { width, isColor });
  const symbols = {
    active: colored("cyan", beatSymbol, isColor),
    done: colored("green", "✓", isColor),
    failed: colored("red", "✗", isColor),
  };
  const stepText = cleanText(text);
  const offset = stepText.search(/: | (?=https?:)/);
  const headText = offset < 0 ? stepText : stepText.slice(0, offset + 1).trimEnd();
  const detailText = offset < 0 ? "" : stepText.slice(offset + 1).trimStart();
  const line = detailText ? `${headText} ${colored("dim", detailText, isColor)}` : colored("dim", headText, isColor);
  return [` ${symbols[state]}  ${clipText(line, width - 5)}`];
}

function drawTodo({ text, state }: TodoItem, { width, isColor }: AnswerOptions): string {
  const line = clipText(cleanText(text), width - 7);
  switch (state) {
    case "done":
      return `    ${colored("green", "☑", isColor)} ${colored("dim", line, isColor)}`;
    case "active":
      return `    ${colored("cyan", "◻", isColor)} ${colored("bold", line, isColor)}`;
    case "open":
      return `    ☐ ${line}`;
    case "dropped":
      return `    ${colored("dim", `☒ ${line}`, isColor)}`;
  }
}

function drawThought(text: string, options: Pick<AnswerOptions, "width" | "isColor">): string[] {
  return drawGrey(text.slice(-THOUGHT_LIMIT), Number.POSITIVE_INFINITY, options).slice(-THOUGHT_LINES);
}

function drawGrey(text: string, limit: number, { width, isColor }: Pick<AnswerOptions, "width" | "isColor">): string[] {
  const lines = text
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line) => wrapText(cleanText(line.replace(/\*\*|`/g, "")), width - 5, limit));
  return lines.slice(0, limit).map((line) => ` ${colored("dim", `┊  ${line}`, isColor)}`);
}
