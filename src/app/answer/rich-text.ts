const ESCAPE_CODE = "\u001b";
const STYLE_PATTERN = new RegExp(`${ESCAPE_CODE}\\[[0-9;]*m`, "g");
/** Links the terminal could open by itself; the address is written out instead. */
const HYPERLINK_PATTERN = new RegExp(`${ESCAPE_CODE}\\]8;[^${ESCAPE_CODE}\u0007]*(?:\u0007|${ESCAPE_CODE}\\\\)`, "g");
const LINK_PATTERN = /(?<!!)\[(?!https?:)[^\]]+\]\((https?:[^)\s]+)\)/g;
const RESET_CODE = "\u001b[0m";
/** What each "off" code ends, as the first number of the codes it switches off. */
const OFF_CODES: Readonly<Record<string, RegExp>> = {
  "22": /^[12]$/,
  "23": /^3$/,
  "24": /^4$/,
  "29": /^9$/,
  "39": /^(?:3[0-8]|9[0-7])(?:;|$)/,
  "49": /^(?:4[0-8]|10[0-7])(?:;|$)/,
};

/**
 * Draws an answer written in Markdown for the terminal: tables, lists, code in
 * colours, bold and links. Every line stands on its own, so the screen can cut,
 * scroll and mark them one by one.
 */
export function drawRichText(body: string, width: number, isColor: boolean): string[] {
  const richText = Bun.markdown.ansi(withLineBreaks(safeText(body)), {
    columns: width,
    colors: isColor,
    hyperlinks: true,
  });
  const lines = richText.replace(HYPERLINK_PATTERN, "").trimEnd().split("\n");
  // Only code can still be too long: it is not broken by words.
  const shownLines = lines.flatMap((line) =>
    Bun.stringWidth(line) > width ? Bun.wrapAnsi(line, width, { hard: true, trim: false }).split("\n") : [line],
  );
  return withOwnStyles(shownLines).map((line) => line.trimEnd());
}

/** The text without its Markdown marks, as it stands on the screen. */
export function withoutMarks(body: string): string {
  return body
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, "$1 ($2)")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^(\s*)[-*+]\s+/gm, "$1• ");
}

/** Text from a model or a web page must not move the cursor or hide what it says. */
function safeText(body: string): string {
  return Bun.stripANSI(body)
    .replace(/\t/g, "  ")
    .replace(/[^\P{Cc}\n]|[^\P{Cf}‍]/gu, "");
}

/** Markdown joins lines; a writer who starts a new line means one. The address of a link is written behind its text. */
function withLineBreaks(body: string): string {
  let isCode = false;
  return body
    .split("\n")
    .map((line) => {
      const isFence = /^\s*(?:```|~~~)/.test(line);
      if (isFence) isCode = !isCode;
      if (isFence || isCode || !line.trim()) return line;
      const text = line.replace(LINK_PATTERN, "$& ($1)");
      // A row of a table ends by itself, and a space behind it can make it plain text.
      return text.includes("|") ? text.trimEnd() : `${text}  `;
    })
    .join("\n");
}

/** A style that goes on over several lines is started again on each of them. */
function withOwnStyles(lines: readonly string[]): string[] {
  let codes: readonly string[] = [];
  return lines.map((line) => {
    const prefixText = codes.map((code) => `\u001b[${code}m`).join("");
    for (const [style] of line.matchAll(STYLE_PATTERN)) codes = codesAfter(codes, style.slice(2, -1));
    return `${prefixText}${line}${codes.length > 0 ? RESET_CODE : ""}`;
  });
}

function codesAfter(codes: readonly string[], code: string): readonly string[] {
  if (code === "" || code === "0") return [];
  const pattern = OFF_CODES[code];
  return pattern ? codes.filter((active) => !pattern.test(active)) : [...codes, code];
}
