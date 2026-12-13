/** Words in a tool's name that say it changes, sends, starts or buys something. */
const ACTING_WORDS: ReadonlySet<string> = new Set(
  (
    "accept add answer append apply approve archive assign block book buy call cancel clear click close comment commit " +
    "convert copy create deactivate delete deploy disable dismiss drag draft drop duplicate edit enable evaluate " +
    "execute fill fork forward install invite invoke join kick kill label lock make mark merge modify move mute open " +
    "order patch pause pay pin post press publish purge push put react reboot record remove rename reply request " +
    "resolve restart restore resume revoke run save schedule select send set share sign start stop submit subscribe " +
    "transfer trash trigger type unarchive unassign unblock unlabel unlock unmark untrash update upload upsert write"
  ).split(" "),
);
const READING_WORDS: ReadonlySet<string> = new Set(
  (
    "browse capture check count describe diff docs download explain extract fetch find get history inspect list look " +
    "lookup map parse preview profile query read recent scan scrape screenshot search show snapshot stats status " +
    "summarize thread verify view"
  ).split(" "),
);

interface ToolHints {
  readonly name: string;
  readonly isReadOnly: boolean | undefined;
}

/**
 * Whether a tool may be used without asking. The service's own word counts;
 * without it the name must say that the tool looks, and nothing that it acts.
 * A wrong guess only costs the owner one question.
 */
export function isReadingTool({ name, isReadOnly }: ToolHints): boolean {
  if (isReadOnly !== undefined) return isReadOnly;
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/);
  return !words.some((word) => ACTING_WORDS.has(word)) && words.some((word) => READING_WORDS.has(word));
}
