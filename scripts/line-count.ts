/**
 * The number of lines a source file actually contains. A trailing newline ends
 * the last line; it does not add an empty one. One definition, so the reported
 * number and any boundary in a test agree.
 */
export function lineCount(source: string): number {
  if (source.length === 0) return 0;
  return source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
}
