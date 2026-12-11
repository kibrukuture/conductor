import { ConductorError, isRecord } from "#src/shared/core.ts";

/**
 * A failure of the runtime itself (its CLI exiting non-zero, unreadable
 * output, a thread that no longer exists), as opposed to a failure of the work
 * the runtime was asked to do. It is thrown only by runtime adapters, so the
 * engine can tell the two apart by type instead of by matching error text.
 *
 * A missing thread keeps the `not_found` code: session rematerialization
 * replaces exactly those threads.
 */
export class RuntimeUnavailableError extends ConductorError {
  public readonly isThreadMissing: boolean;

  constructor(message: string, isThreadMissing: boolean, details?: unknown) {
    super(isThreadMissing ? "not_found" : "internal", message, details, !isThreadMissing);
    this.isThreadMissing = isThreadMissing;
    this.name = "RuntimeUnavailableError";
  }
}

/**
 * How a runtime failure is named in a run_failed event payload. `turn_broken`
 * is a turn the model provider broke off: the runtime is up and said so.
 */
const RUNTIME_FAILURE_KINDS = ["thread_missing", "unavailable", "login_expired", "refused", "turn_broken"] as const;
export type RuntimeFailureKind = (typeof RUNTIME_FAILURE_KINDS)[number];

/**
 * Names the runtime failure behind an error, or null when the error may be
 * retried as it is. A rejected login and a prompt the runtime refuses for good
 * never reached the agent, so they say nothing about the work either.
 */
export function runtimeFailureKindOf(error: unknown): RuntimeFailureKind | null {
  if (error instanceof RuntimeUnavailableError) return error.isThreadMissing ? "thread_missing" : "unavailable";
  if (!(error instanceof ConductorError)) return null;
  if (isRecord(error.details) && error.details["reauth"] === true) return "login_expired";
  return error.isRetryable ? null : "refused";
}

/** Whether a failure says the whole runtime is down, rather than one conversation on it. */
export function isRuntimeWide(kind: RuntimeFailureKind): boolean {
  return kind === "unavailable" || kind === "login_expired";
}

/** Reads the runtime failure a run_failed payload carries, if any. */
export function runtimeFailureKindIn(payload: Record<string, unknown>): RuntimeFailureKind | null {
  const kind = payload["runtimeFailure"];
  return RUNTIME_FAILURE_KINDS.find((known) => known === kind) ?? null;
}
