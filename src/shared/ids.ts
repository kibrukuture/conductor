// Branded ids make the string-typed identifiers distinguishable at compile
// time. They have no runtime representation; the brand exists only in the type
// system, and the single cast in `brand` is the one boundary.
declare const idBrand: unique symbol;

export type Brand<T, B extends string> = T & { readonly [idBrand]: B };
export type Ulid = Brand<string, "Ulid">;
export type WorkspaceId = Brand<string, "WorkspaceId">;
export type SessionId = Brand<string, "SessionId">;
export type PlanId = Brand<string, "PlanId">;
export type StepId = Brand<string, "StepId">;
export type RunId = Brand<string, "RunId">;
export type ApprovalId = Brand<string, "ApprovalId">;

/** Marks a value as already validated for its id role. */
export function brand<T extends string>(value: string): Brand<string, T> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a brand has no runtime representation.
  return value as Brand<string, T>;
}
