/** Hard and prompt limits for one merge review. */
export const MAX_DIFF_CHARS = 200_000;
export const MAX_PROMPT_DIFF_CHARS = 400_000;
export const CHUNK_CHARS = 360_000;
export const MAX_CHUNKS = 32;
/** Chunks are independent; this many in flight keeps the wall clock bounded. */
export const REVIEW_LIMIT = 6;

/** The whole scoped diff must fit this budget, independent of chunking. */
export const MAX_TOTAL_DIFF_CHARS = 8_000_000;

export interface DiffChunk {
  readonly diff: string;
  readonly paths: readonly string[];
}

function diffPath(section: string): string | null {
  const match = /^diff --git a\/(.+?) b\/(.+)$/m.exec(section);
  if (!match) return null;
  return match[2] ?? null;
}

/**
 * Splits a large merge diff into chunks at hunk boundaries, so every changed
 * line reaches the reviewer. Chunks never join unrelated files beyond the
 * character budget.
 */
export function splitMergeDiff(diff: string): DiffChunk[] {
  const sections = diff.split(/\n(?=diff --git )/);
  const chunks: DiffChunk[] = [];
  let body = "";
  let paths: string[] = [];
  let path: string | null = null;

  const flush = () => {
    if (body.length === 0) return;
    chunks.push({ diff: body, paths: [...new Set(paths)] });
    body = "";
    paths = [];
  };

  for (const section of sections) {
    const nextPath = diffPath(section);
    if (nextPath) path = nextPath;
    if (section.length > CHUNK_CHARS) {
      flush();
      const hunkList = section.split(/\n(?=@@ )/);
      let part = "";
      for (const hunkText of hunkList) {
        if (part.length > 0 && part.length + hunkText.length + 1 > CHUNK_CHARS) {
          chunks.push({ diff: part, paths: path ? [path] : [] });
          part = "";
        }
        part = part.length === 0 ? hunkText : `${part}\n${hunkText}`;
      }
      if (part.length > 0) chunks.push({ diff: part, paths: path ? [path] : [] });
      continue;
    }
    if (body.length > 0 && body.length + section.length + 1 > CHUNK_CHARS) flush();
    body = body.length === 0 ? section : `${body}\n${section}`;
    if (path) paths.push(path);
  }
  flush();
  return chunks;
}

/** The hunk that contains a cited new-file line, or null when the line is not in the diff. */
export function hunkAt(diff: string, path: string, line: number): string | null {
  const section = diff.split(/\n(?=diff --git )/).find((entry) => diffPath(entry) === path);
  if (!section) return null;
  const lines = section.split("\n");
  let body: string[] = [];
  let firstLine = 0;
  let count = 0;
  const inRange = () => line >= firstLine && line < firstLine + Math.max(count, 1);
  for (const text of lines) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (header) {
      if (body.length > 0 && inRange()) return body.join("\n");
      firstLine = Number(header[1]);
      count = Number(header[2] ?? 1);
      body = [text];
      continue;
    }
    if (body.length > 0) body.push(text);
  }
  return body.length > 0 && inRange() ? body.join("\n") : null;
}
