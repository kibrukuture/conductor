import { COMMANDS } from "#src/app/chat/menu-entry.ts";
import { CREATOR_TEXT } from "#src/app/creator-text.ts";

type HelpGroup = readonly [title: string, entries: readonly (readonly [command: string, detail: string])[]];

const HELP_GROUPS: readonly HelpGroup[] = [
  [
    "Start here",
    [
      ["conduct", "Open the chat: ask anything, give small jobs, say what to build and where"],
      ['conduct run "<idea>"', "Plan it, build it, check it and merge it without the chat; again to continue"],
      ["conduct status", "Watch what is being built; Ctrl+C closes only the screen (--json for programs)"],
      ["conduct check [path]", "Check a project against Conductor's rules (--ref <commit>, --json)"],
      ["conduct key", "Give your OpenCode Go key once, for its models in /model (--remove forgets it)"],
      ["conduct tools", "Your connected tools; add <address, command or JSON>, copy, sign-in, on, off, remove, check"],
      ["conduct update", "Bring Conductor itself to the latest version"],
      ["conduct help", "This list"],
    ],
  ],
  ["In the chat", COMMANDS.map(({ label, detail }) => [label, detail] as const)],
  [
    "Keys in the chat",
    [
      ["Enter", "Send; Shift+Enter, Option+Enter or Ctrl+J starts a new line"],
      ["@", "Pick a file of the project"],
      ["Ctrl+V", "Paste a picture; files can also be dropped on the window"],
      ["Mouse", "Drag over text to copy it; double click takes a word, triple click a line"],
      ["Wheel, Page Up", "Scroll back"],
      ["Esc", "Stop the answer being written"],
      ["Ctrl+C twice", "Close the chat; the work goes on"],
    ],
  ],
  [
    "Stop and continue",
    [
      ["conduct stop", "Stop all work here; nothing is lost"],
      ["conduct resume", "Continue stopped work"],
      ["conduct daemon", "Keep working in this terminal until it is closed"],
      ["conduct tick", "Do one round of work and end"],
    ],
  ],
  [
    "Plans and steps",
    [
      ["conduct plan <what>", "create, propose, show, priority, delete, approve, cancel, pause or resume a plan"],
      ["conduct step <what>", "next, done, block or start a step"],
      ["conduct task list|create", "The orders that were given"],
      ["conduct why <step>", "Why a step is where it is (--plan <id>)"],
      ["conduct approvals", "What waits for a yes; approve <id> or deny <id> answers it"],
      ["conduct repair <kind> <id>", "Bring a step, plan, finish or daemon back (--action <action> --reason <text>)"],
      ["conduct classify <request>", "How Conductor would treat a request"],
      ["conduct fact publish|list", "Notes that agents share (--subject <text>, --scope node|cohort|tree|global)"],
    ],
  ],
  [
    "Models and limits",
    [
      ["conduct models", "Which model does what; models set <role> <model...> changes it"],
      ["conduct budget", "What was used; budget set --scope day --attempts N --reason <text> limits it"],
    ],
  ],
  [
    "Looking after Conductor",
    [
      ["conduct doctor", "Is everything healthy?"],
      ["conduct selfcheck", "Find and clean up what was left behind (--dry-run only looks)"],
      ["conduct sessions", "The agent conversations; attach <session> and detach <session> change them"],
      ["conduct steward <what>", "status, run, pause, resume, history, defer <plan> or undefer <plan>"],
      ["conduct eval --file <cases>", "Score the planner or the classifier on written cases"],
      ["conduct mcp", "Offer Conductor's tools to another program"],
    ],
  ],
];

/** Everything Conductor can do, in the owner's words. */
export function helpText(): string {
  const width = Math.max(...HELP_GROUPS.flatMap(([, entries]) => entries.map(([command]) => command.length))) + 3;
  const groupTexts = HELP_GROUPS.map(([title, entries]) =>
    [title, ...entries.map(([command, detail]) => `  ${command.padEnd(width)}${detail}`)].join("\n"),
  );
  return [
    "Conductor builds what you ask for: it plans, builds, checks and merges.",
    `Created by ${CREATOR_TEXT}`,
    "`conduct` and `conductor` are the same command.",
    ...groupTexts,
  ].join("\n\n");
}
