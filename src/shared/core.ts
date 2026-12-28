/** Why Conductor refuses to do something. It is said in one line, without the place in the code. */
export type ErrorCode = "invalid_input" | "conflict" | "internal";

export class ConductorError extends Error {
  public readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "ConductorError";
  }
}

/** The value as a plain object, copied, or null when it is not one. */
export function asRecord(input: unknown): Record<string, unknown> | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  return { ...input };
}

/** The items of an unknown array, or none. */
export function unknownList(input: unknown): unknown[] {
  if (!Array.isArray(input)) return [];
  const entries: unknown[] = [];
  for (const entry of input) entries.push(entry);
  return entries;
}

/** The parsed text, or null when it is not JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** What went wrong, in words, whatever was thrown. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
