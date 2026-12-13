import type { AgentUpdate, TodoItem } from "#src/runtime/runtime/types.ts";

/** A tool the agent used, or a line it wrote before it used the next one. */
export interface AnswerStep {
  readonly id: string;
  readonly text: string;
  readonly state: "note" | "active" | "done" | "failed";
}

/** What the agent has done so far for one answer. Only what it really sent is in here. */
export interface AnswerState {
  readonly thoughtText: string;
  readonly steps: readonly AnswerStep[];
  readonly todoItems: readonly TodoItem[];
  readonly answerText: string;
}

export const EMPTY_ANSWER_STATE: AnswerState = { thoughtText: "", steps: [], todoItems: [], answerText: "" };

export function applyUpdate(answerState: AnswerState, event: AgentUpdate): AnswerState {
  switch (event.kind) {
    case "thought":
      return { ...answerState, thoughtText: event.text };
    case "text":
      return { ...answerState, answerText: event.text };
    case "todo":
      return { ...answerState, todoItems: event.items };
    case "action": {
      const { id, text, state } = event;
      if (answerState.steps.some((step) => step.id === id)) {
        const steps = answerState.steps.map((step) => (step.id === id ? { id, state, text: text || step.text } : step));
        return { ...answerState, steps };
      }
      // What it thought and wrote before a tool is not the answer but what led to the tool.
      const noteSteps = [answerState.thoughtText, answerState.answerText].flatMap((note, index): AnswerStep[] =>
        note.trim() ? [{ id: `note-${answerState.steps.length}-${index}`, text: note, state: "note" }] : [],
      );
      return {
        ...answerState,
        answerText: "",
        thoughtText: "",
        steps: [...answerState.steps, ...noteSteps, { id, text, state }],
      };
    }
  }
}

const COUNT_WORDS: readonly (readonly [pattern: RegExp, one: string, many: string])[] = [
  [/Searched the web/, "web search", "web searches"],
  [/Read https?:/, "page read", "pages read"],
  [/Asked a helper/, "helper", "helpers"],
  [/Read (?!https?:)|Looked |Searched the (?!web)/, "look at files", "looks at files"],
  [/Used /, "tool used", "tools used"],
  [/Ran /, "command", "commands"],
  [/(?:Wrote|Changed|Edited) /, "file written", "files written"],
];

/** The work behind a finished answer in one line, or null when it only wrote. */
export function workText(answerState: AnswerState, seconds: number): string | null {
  const counts = COUNT_WORDS.flatMap(([pattern, one, many]) => {
    const { length } = answerState.steps.filter((step) => step.state === "done" && pattern.test(step.text));
    return length === 0 ? [] : [`${length} ${length === 1 ? one : many}`];
  });
  return counts.length > 0 ? [`${seconds}s`, ...counts].join("   ") : null;
}
