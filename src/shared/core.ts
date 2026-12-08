const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now: number = Date.now()): Ulid {
  let time = "";
  let t = Math.max(0, Math.floor(now));
  for (let i = 0; i < 10; i++) {
    time = ENCODING[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let rand = "";
  for (const b of bytes) rand += ENCODING[b % 32];
  return assertUlid(time + rand);
}

export type { ApprovalId, PlanId, RunId, SessionId, StepId, Ulid, WorkspaceId } from "#src/shared/ids.ts";

import { assertUlid, type Ulid } from "#src/shared/ids.ts";

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export class FixedClock implements Clock {
  constructor(private t: number) {}
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
  set(t: number): void {
    this.t = t;
  }
}

export type ErrorCode =
  | "invalid_input"
  | "not_found"
  | "conflict"
  | "lease_held"
  | "approval_required"
  | "budget_exhausted"
  | "policy_denied"
  | "internal";

export class ConductorError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
    public readonly retryable: boolean = false,
  ) {
    super(message);
    this.name = "ConductorError";
  }
}

const SENSITIVE_KEY = /token|secret|password|authorization|api[-_]?key/i;
const SECRET_SHAPES = [
  /\bBearer\s+[A-Za-z0-9._-]+/g,
  /\bsk-[A-Za-z0-9_-]{6,}\b/g,
  /\bghp_[A-Za-z0-9]{6,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{6,}\b/g,
];

/**
 * Removes secrets from a value before it is stored or logged. A sensitive key
 * is masked whole; a secret-looking string is masked in place.
 */
export function redact(source: unknown): unknown {
  if (Array.isArray(source)) return source.map((entry) => redact(entry));
  if (source && typeof source === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(source as Record<string, unknown>)) {
      // A count under a sensitive-looking key (tokensBefore) is not a secret.
      output[key] = SENSITIVE_KEY.test(key) && typeof inner !== "number" ? "[REDACTED]" : redact(inner);
    }
    return output;
  }
  if (typeof source === "string") {
    let text = source;
    for (const pattern of SECRET_SHAPES) text = text.replace(pattern, "[REDACTED]");
    return text;
  }
  return source;
}

const NETWORK_ERROR =
  /(fetch failed|network|offline|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|getaddrinfo)/i;

/** True for failures that mean "the network is gone", not "the work is wrong". */
export function isNetworkError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  if (NETWORK_ERROR.test(message)) return true;
  const cause = error instanceof Error ? error.cause : undefined;
  return cause !== undefined && cause !== error && isNetworkError(cause);
}

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function toJson(document: unknown): string {
  return JSON.stringify(document ?? null);
}

export function clamp(candidate: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, candidate));
}

export function hashString(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return ((h2 >>> 0).toString(16) + (h1 >>> 0).toString(16)).padStart(16, "0");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function assertNever(impossible: never): never {
  throw new ConductorError("internal", `unexpected value: ${String(impossible)}`);
}

/** SQLite hands back untyped rows; repositories narrow at this single seam. */
export function rows<T>(input: unknown): T[] {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- SQLite rows are untyped at this boundary.
  return input as T[];
}

export function row<T>(input: unknown): T | null {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- SQLite rows are untyped at this boundary.
  return input as T | null;
}

/** A runtime check that also narrows a string to its allowed set. */
export function isOneOf<T extends string>(candidate: unknown, allowed: readonly T[]): candidate is T {
  return typeof candidate === "string" && allowed.some((entry) => entry === candidate);
}

/** A flag value that is a string, never a bare boolean switch. */
export function flag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const stringFlag = flags[name];
  return typeof stringFlag === "string" ? stringFlag : undefined;
}

/** A row just written must read back; if it did not, the write is broken. */
export function mustExist<T>(input: T | null | undefined, what: string): T {
  if (input === null || input === undefined) {
    throw new ConductorError("internal", `${what} disappeared after write`);
  }
  return input;
}
