/** A file whose name a tool dictates, though it looks like a note by its name. What stands in it has to be what that tool reads, or it is a note under a borrowed name. */
interface ToolFile {
  readonly name: RegExp;
  /** Whether a text without its remarks is something this tool reads, from its first sign to its last. */
  readonly isRead: (text: string) => boolean;
}
const everyLine =
  (line: RegExp) =>
  (text: string): boolean => {
    const lines = text.split("\n").filter((one) => one.trim() !== "");
    return lines.length > 0 && lines.every((one) => line.test(one.trim()));
  };
/** `name(…)`, one after the other, as deep as they like, and nothing between them. */
function areCalls(text: string): boolean {
  const plain = text.replaceAll(/"(?:[^"\\]|\\.)*"/gs, "_").replaceAll(/\\./g, "_");
  let [depth, outside, calls] = [0, "", 0];
  for (const sign of plain) {
    if (sign === "(") {
      // What opens the outermost brackets is the name of a call, alone.
      if (depth === 0 && !/^\s*[A-Za-z_]\w*\s*$/.test(outside)) return false;
      if (depth === 0) [outside, calls] = ["", calls + 1];
      depth += 1;
    } else if (sign === ")") {
      depth -= 1;
      if (depth < 0) return false;
    } else if (depth === 0) outside += sign;
  }
  return depth === 0 && calls > 0 && outside.trim() === "";
}
const TOOL_FILES: readonly ToolFile[] = [
  { name: /^CMakeLists\.txt$/, isRead: areCalls },
  { name: /^(?:BUILD|WORKSPACE)$/, isRead: areCalls },
  {
    name: /^(?:requirements|constraints)(?:[-_.]\w+)*\.txt$/,
    isRead: everyLine(
      /^(?:-{1,2}[a-z][\w-]*(?:[ =]\S+)?|[\w.-]+(?:\[[\w., -]+\])?(?:\s*@\s*\S+|\s*(?:[=<>!~]=?=?\s*[\w.*+!-]+\s*,?\s*)*)(?:;.*)?\\?)$/,
    ),
  },
  { name: /^robots\.txt$/, isRead: everyLine(/^(?:user-agent|allow|disallow|sitemap|crawl-delay|host):\s*\S*$/i) },
  { name: /^CNAME$/, isRead: everyLine(/^(?:[a-z\d-]+\.)+[a-z]{2,}$/i) },
  { name: /^VERSION$/, isRead: (text) => /^v?\d+(?:\.\d+)+(?:[-+][\w.]+)?$/.test(text.trim()) },
];
const REMARK = /^\s*#/;
const LICENCE = /\b(?:copyright|licen[cs]ed?|SPDX)\b/i;
/** Under which licence it may be used stands at the top of many files, and says nothing of how far anybody is. */
function withoutLicence(lines: readonly string[]): readonly string[] {
  const end = lines.findIndex((line) => !REMARK.test(line));
  return LICENCE.test(lines.slice(0, Math.max(0, end)).join("\n")) ? lines.slice(end) : lines;
}

/** Whether a tool reads this file by its name, and everything in it is for that tool. With more remarks than lines for the tool it is a note, whatever its name. */
export function isToolFile(name: string, text: string): boolean {
  const tool = TOOL_FILES.find((one) => one.name.test(name));
  if (tool === undefined) return false;
  const lines = withoutLicence(text.split(/\r?\n/).filter((line) => line.trim() !== ""));
  const remarks = lines.filter((line) => REMARK.test(line)).length;
  if (remarks > lines.length - remarks) return false;
  const bare = lines
    .filter((line) => !REMARK.test(line))
    .map((line) => line.replace(/\s#(?=(?:[^"]*"[^"]*")*[^"]*$).*$/, ""));
  return tool.isRead(bare.join("\n"));
}
