import { describe, expect, test } from "bun:test";
import { expectTypeOf } from "expect-type";
import type { AcceptanceCriterion, CriterionResult } from "#src/agent/verify.ts";
import { assertNever, mustExist, parseJson, ulid } from "#src/shared/core.ts";
import {
  assertPlanId,
  isPlanId,
  type PlanId,
  type RunId,
  type SessionId,
  type StepId,
  type Ulid,
} from "#src/shared/ids.ts";

function narrowCriterion(criterion: AcceptanceCriterion): string | null {
  if (criterion.kind === "command") {
    expectTypeOf(criterion.command).toEqualTypeOf<string>();
    expectTypeOf(criterion.expectedExit).toEqualTypeOf<number | undefined>();
    return criterion.command;
  }
  if (criterion.kind === "artifact") {
    expectTypeOf(criterion.path).toEqualTypeOf<string>();
    expectTypeOf(criterion.minBytes).toEqualTypeOf<number | undefined>();
    return criterion.path;
  }
  if (criterion.kind === "file") {
    expectTypeOf(criterion.exists).toEqualTypeOf<boolean | undefined>();
    return criterion.path;
  }
  return null;
}

function mustExistShape(): void {
  const nullable = (): string | null => null;
  expectTypeOf(mustExist(nullable(), "value")).toEqualTypeOf<string>();
  const optional = (): number | undefined => undefined;
  expectTypeOf(mustExist(optional(), "value")).toEqualTypeOf<number>();
  expectTypeOf(mustExist({ id: "p1" }, "value")).toEqualTypeOf<{ id: string }>();
}

function resultFields(result: CriterionResult): void {
  expectTypeOf(result.hasPassed).toEqualTypeOf<boolean>();
  expectTypeOf(result.kind).toEqualTypeOf<AcceptanceCriterion["kind"]>();
}

describe("compile-time type tests", () => {
  test("branded ids are not interchangeable with strings or each other", () => {
    expectTypeOf<PlanId>().toMatchTypeOf<string>();
    expectTypeOf<string>().not.toMatchTypeOf<PlanId>();
    expectTypeOf<PlanId>().not.toEqualTypeOf<StepId>();
    expectTypeOf<PlanId>().not.toEqualTypeOf<SessionId>();
    expectTypeOf<StepId>().not.toEqualTypeOf<RunId>();
    expectTypeOf<PlanId>().not.toMatchTypeOf<RunId>();
  });

  test("ulid and the brand constructor produce the branded types", () => {
    expectTypeOf(ulid()).toEqualTypeOf<Ulid>();
    expectTypeOf(ulid()).toMatchTypeOf<string>();
    expectTypeOf(assertPlanId(ulid())).toEqualTypeOf<PlanId>();
    const candidate: string = ulid();
    if (isPlanId(candidate)) expectTypeOf(candidate).toEqualTypeOf<PlanId>();
    expectTypeOf<Ulid>().not.toMatchTypeOf<PlanId>();
  });

  test("mustExist removes null and undefined", () => {
    expectTypeOf(mustExistShape).toBeFunction();
  });

  test("acceptance criteria narrow by kind", () => {
    expectTypeOf(narrowCriterion).returns.toEqualTypeOf<string | null>();
    expectTypeOf<AcceptanceCriterion>().toMatchTypeOf<{ kind: string }>();
    expectTypeOf(resultFields).toBeFunction();
  });

  test("assertNever accepts only never and returns never", () => {
    const impossible = (value: never): never => assertNever(value);
    expect(impossible).toBeFunction();
  });

  test("parseJson returns the requested type", () => {
    expectTypeOf(parseJson<number>("1", 0)).toEqualTypeOf<number>();
    expectTypeOf(parseJson<{ a: string } | null>("{}", null)).toEqualTypeOf<{ a: string } | null>();
  });

  test("the runtime assertions themselves execute", () => {
    expect(narrowCriterion({ kind: "command", command: "true" })).toBe("true");
    expect(resultFields).toBeFunction();
  });
});
