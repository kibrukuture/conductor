/** The file itself and every file it reaches through imports, sorted. */
export function reachOf(file: string, targetsByFile: ReadonlyMap<string, readonly string[]>): string[] {
  const reached = new Set([file]);
  const waiting = [file];
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    for (const target of targetsByFile.get(next) ?? []) {
      if (reached.has(target)) continue;
      reached.add(target);
      waiting.push(target);
    }
  }
  return [...reached].toSorted();
}
