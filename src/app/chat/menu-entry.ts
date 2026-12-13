import type { ComposerState } from "#src/app/chat/composer.ts";

/** One row of the list above the message box: a command, a file or a model. */
export interface MenuEntry {
  readonly label: string;
  readonly detail: string;
  /** Marks the one in use. */
  readonly isCurrent?: boolean;
}

export const COMMANDS = [
  { label: "/model", detail: "Choose the model that does the work" },
  { label: "/tools", detail: "Your connected services: add, sign in, switch off" },
  { label: "/diff", detail: "See every change, checked against the rules" },
  { label: "/stop", detail: "Stop the work now; nothing is lost" },
  { label: "/resume", detail: "Continue work that was stopped" },
  { label: "/cancel", detail: "Drop the newest order that is not finished" },
  { label: "/copy", detail: "Copy the last answer" },
  { label: "/undo", detail: "Take back the last finished order" },
  { label: "/clear", detail: "Start with an empty chat" },
  { label: "/help", detail: "Keys, files and pictures" },
  { label: "/quit", detail: "Close the chat; the work goes on" },
] as const satisfies readonly MenuEntry[];
export type CommandName = (typeof COMMANDS)[number]["label"];

const MATCH_LIMIT = 50;

export function commandEntries(text: string): readonly MenuEntry[] {
  if (!/^\/\S*$/.test(text)) return [];
  return COMMANDS.filter((entry) => entry.label.startsWith(text.toLowerCase()));
}

/** The `@name` being written at the cursor, if there is one. */
export function fileQuery({
  text,
  cursor,
}: Pick<ComposerState, "text" | "cursor">): { readonly query: string; readonly from: number } | null {
  const match = /(?:^|\s)@(\S*)$/u.exec(text.slice(0, cursor));
  const query = match?.[1];
  return query === undefined ? null : { query, from: cursor - query.length - 1 };
}

/** Best matches first: the name itself, then the folder, then letters in order. */
export function fileEntries(paths: readonly string[], query: string): readonly MenuEntry[] {
  const scored = paths.flatMap((path) => {
    const score = matchScore(path.toLowerCase(), query.toLowerCase());
    return score === null ? [] : [{ path, score }];
  });
  return scored
    .toSorted((a, b) => a.score - b.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, MATCH_LIMIT)
    .map(({ path }) => ({ label: path, detail: "" }));
}

function matchScore(path: string, query: string): number | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (name.startsWith(query)) return 0;
  if (name.includes(query)) return 1;
  if (path.includes(query)) return 2;
  let offset = -1;
  for (const letter of query) {
    offset = path.indexOf(letter, offset + 1);
    if (offset < 0) return null;
  }
  return 3;
}
