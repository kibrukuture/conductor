import { describe, expect, test } from "bun:test";
import { expectTypeOf } from "expect-type";
import { ulid } from "#src/shared/core.ts";
import {
  assertApprovalId,
  assertPlanId,
  assertRunId,
  assertSessionId,
  assertStepId,
  assertUlid,
  assertUuid,
  assertWorkspaceId,
  isApprovalId,
  isPlanId,
  isRunId,
  isSessionId,
  isStepId,
  isUlid,
  isUuid,
  isWorkspaceId,
  type PlanId,
} from "#src/shared/ids.ts";

const ULID_TEXT = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const UUID_TEXT = "550e8400-e29b-41d4-a716-446655440000";

describe("brand predicates", () => {
  test("a ULID is accepted by every id predicate", () => {
    expect(isUlid(ULID_TEXT)).toBe(true);
    expect(isWorkspaceId(ULID_TEXT)).toBe(true);
    expect(isSessionId(ULID_TEXT)).toBe(true);
    expect(isPlanId(ULID_TEXT)).toBe(true);
    expect(isStepId(ULID_TEXT)).toBe(true);
    expect(isRunId(ULID_TEXT)).toBe(true);
    expect(isApprovalId(ULID_TEXT)).toBe(true);
  });

  test("malformed ids are rejected", () => {
    for (const value of ["", "p", "01ARZ3NDEKTSV4RRFFQ69G5FA", "01ARZ3NDEKTSV4RRFFQ69G5FAU", "not-a-ulid"]) {
      expect(isUlid(value)).toBe(false);
      expect(isPlanId(value)).toBe(false);
    }
  });

  test("assert functions return the same text and throw on invalid input", () => {
    expect(String(assertUlid(ULID_TEXT))).toBe(ULID_TEXT);
    expect(String(assertWorkspaceId(ULID_TEXT))).toBe(ULID_TEXT);
    expect(String(assertSessionId(ULID_TEXT))).toBe(ULID_TEXT);
    expect(String(assertPlanId(ULID_TEXT))).toBe(ULID_TEXT);
    expect(String(assertStepId(ULID_TEXT))).toBe(ULID_TEXT);
    expect(String(assertRunId(ULID_TEXT))).toBe(ULID_TEXT);
    expect(String(assertApprovalId(ULID_TEXT))).toBe(ULID_TEXT);
    expect(() => assertPlanId("p")).toThrow("not a plan id");
    expect(() => assertUlid("p")).toThrow("not a ULID");
  });

  test("the generated ULID satisfies its own predicate", () => {
    const generated = ulid();
    expect(isUlid(generated)).toBe(true);
    expect(assertUlid(generated)).toBe(generated);
  });

  test("UUIDs are validated separately", () => {
    expect(isUuid(UUID_TEXT)).toBe(true);
    expect(assertUuid(UUID_TEXT)).toBe(UUID_TEXT);
    expect(isUuid(ULID_TEXT)).toBe(false);
    expect(isUuid("550e8400-e29b-91d4-a716-446655440000")).toBe(false);
    expect(() => assertUuid("nope")).toThrow("not a UUID");
  });

  test("the predicate narrows a string to its branded type", () => {
    const candidate: string = ULID_TEXT;
    if (isPlanId(candidate)) {
      expectTypeOf(candidate).toEqualTypeOf<PlanId>();
    }
    expectTypeOf(assertPlanId(ULID_TEXT)).toEqualTypeOf<PlanId>();
  });
});
