import { CHUNK_CHARS } from "#src/capabilities/truth/application/merge-limits.ts";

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
