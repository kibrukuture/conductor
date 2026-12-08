// Branded ids make the string-typed identifiers distinguishable at compile
// time. They have no runtime representation; validity is established by a
// predicate or an assert, never by a cast.
declare const idSymbol: unique symbol;

export type Brand<T, B extends string> = T & { readonly [idSymbol]: B };
export type Ulid = Brand<string, "Ulid">;
export type WorkspaceId = Brand<string, "WorkspaceId">;
export type SessionId = Brand<string, "SessionId">;
export type PlanId = Brand<string, "PlanId">;
export type StepId = Brand<string, "StepId">;
export type RunId = Brand<string, "RunId">;
export type ApprovalId = Brand<string, "ApprovalId">;

const ULID_TEXT = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUlid(text: string): text is Ulid {
  return ULID_TEXT.test(text);
}

export function isUuid(text: string): boolean {
  return UUID_TEXT.test(text);
}

export function assertUlid(text: string): Ulid {
  if (!isUlid(text)) throw new TypeError(`not a ULID: ${text}`);
  return text;
}

export function assertUuid(text: string): string {
  if (!isUuid(text)) throw new TypeError(`not a UUID: ${text}`);
  return text;
}

function assertBrand<T extends string>(
  text: string,
  label: string,
  guard: (value: string) => value is Brand<string, T>,
): Brand<string, T> {
  if (!guard(text)) throw new TypeError(`not a ${label}: ${text}`);
  return text;
}

export function isWorkspaceId(text: string): text is WorkspaceId {
  return isUlid(text);
}

export function isSessionId(text: string): text is SessionId {
  return isUlid(text);
}

export function isPlanId(text: string): text is PlanId {
  return isUlid(text);
}

export function isStepId(text: string): text is StepId {
  return isUlid(text);
}

export function isRunId(text: string): text is RunId {
  return isUlid(text);
}

export function isApprovalId(text: string): text is ApprovalId {
  return isUlid(text);
}

export function assertWorkspaceId(text: string): WorkspaceId {
  return assertBrand(text, "workspace id", isWorkspaceId);
}

export function assertSessionId(text: string): SessionId {
  return assertBrand(text, "session id", isSessionId);
}

export function assertPlanId(text: string): PlanId {
  return assertBrand(text, "plan id", isPlanId);
}

export function assertStepId(text: string): StepId {
  return assertBrand(text, "step id", isStepId);
}

export function assertRunId(text: string): RunId {
  return assertBrand(text, "run id", isRunId);
}

export function assertApprovalId(text: string): ApprovalId {
  return assertBrand(text, "approval id", isApprovalId);
}
