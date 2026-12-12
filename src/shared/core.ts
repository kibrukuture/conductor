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
  private t: number;

  constructor(t: number) {
    this.t = t;
  }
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
  public readonly code: ErrorCode;
  public readonly details: unknown;
  public readonly isRetryable: boolean;

  constructor(code: ErrorCode, message: string, details?: unknown, isRetryable: boolean = false) {
    super(message);
    this.code = code;
    this.details = details;
    this.isRetryable = isRetryable;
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

/** The value as a plain object, copied, or null when it is not one. */
export function asRecord(input: unknown): Record<string, unknown> | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  return { ...input };
}

/** A safe display string for an unknown value: primitives as themselves, objects as JSON. */
export function textOf(input: unknown): string {
  if (typeof input === "string") return input;
  if (typeof input === "number" || typeof input === "boolean" || typeof input === "bigint") return String(input);
  if (input === null || input === undefined) return "";
  return JSON.stringify(input) ?? "";
}

/** The items of an unknown array, or none. */
export function unknownList(input: unknown): unknown[] {
  if (!Array.isArray(input)) return [];
  const entries: unknown[] = [];
  for (const entry of input) entries.push(entry);
  return entries;
}

/** The plain objects of an unknown array, skipping the rest. */
export function recordList(input: unknown): Record<string, unknown>[] {
  return unknownList(input)
    .map((entry) => asRecord(entry))
    .filter((entry) => entry !== null);
}

/** The text entries of an unknown array, skipping the rest. */
export function textList(input: unknown): string[] {
  const entries: string[] = [];
  for (const entry of unknownList(input)) {
    if (typeof entry === "string") entries.push(entry);
  }
  return entries;
}

/** A JSON array of strings, or null when the value is not one. */
export function stringList(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const entries: string[] = [];
  for (const entry of input) {
    if (typeof entry !== "string") return null;
    entries.push(entry);
  }
  return entries;
}

/**
 * Removes secrets from a value before it is stored or logged. A sensitive key
 * is masked whole; a secret-looking string is masked in place.
 */
export function redact(source: unknown): unknown {
  if (Array.isArray(source)) return source.map((entry) => redact(entry));
  const sourceRecord = asRecord(source);
  if (sourceRecord) {
    const output: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(sourceRecord)) {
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

/** The parsed text, or null when there is none or it is not JSON. */
export function parseJson(text: string | null | undefined): unknown {
  if (text === null || text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The stored JSON object, or an empty one when there is none. */
export function parseRecord(text: string | null | undefined): Record<string, unknown> {
  return asRecord(parseJson(text)) ?? {};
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
/** The allowed option the candidate equals, or undefined. */
export function oneOf<const T extends string>(candidate: unknown, allowedOptions: readonly T[]): T | undefined {
  return allowedOptions.find((entry) => entry === candidate);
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

/** What went wrong, in words, whatever was thrown. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Stops a process and everything in its group at once. False when it had already ended. */
export function killGroup(pid: number): boolean {
  // -1 and -0 would mean every process of the user, or Conductor's own group.
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  return sendKill(-pid) || sendKill(pid);
}

function sendKill(pid: number): boolean {
  try {
    return process.kill(pid, "SIGKILL");
  } catch {
    return false;
  }
}
