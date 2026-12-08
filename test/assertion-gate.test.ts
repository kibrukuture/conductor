import { describe, expect, test } from "bun:test";
import { evaluateAssertions, scanSource } from "#scripts/assertions.ts";

function rules(source: string): string[] {
  return scanSource(source, "src/probe.ts").map((entry) => entry.rule);
}

describe("assertion gate", () => {
  test("as is banned and as const is allowed", () => {
    expect(rules("const a = value as string;")).toEqual(["as-cast"]);
    expect(rules("const a = { x: 1 } as const;")).toEqual([]);
  });

  test("angle-bracket assertions, any and non-null are separate rules", () => {
    expect(rules("const a = <number>value;")).toEqual(["type-assertion"]);
    expect(rules("const a: any = 1;")).toEqual(["any"]);
    expect(rules("const a = value!;")).toEqual(["non-null"]);
  });

  test("as any counts as both a cast and any", () => {
    expect(rules("const a = value as any;")).toEqual(["as-cast", "any"]);
  });

  test("every any position is detected, including nested type arguments", () => {
    expect(rules("type T = any;")).toEqual(["any"]);
    expect(rules("const xs: any[] = [];")).toEqual(["any"]);
    expect(rules("async function f(): Promise<any> { return 1; }")).toEqual(["any"]);
    expect(rules("function g(cb: (x: any) => void) { cb(1); }")).toEqual(["any"]);
    expect(rules("const m: Record<string, any> = {};")).toEqual(["any"]);
    expect(rules("function h<T extends any>(x: T) { return x; }")).toEqual(["any"]);
  });

  test("ordinary typed code has no assertions", () => {
    expect(rules("const a: number = 1; function f(x: string): string { return x; }")).toEqual([]);
  });

  test("a clean tree passes with no allowance", () => {
    const verdict = evaluateAssertions([]);
    expect(verdict.clean).toBe(true);
    expect(verdict.sites).toEqual([]);
  });

  test("one site fails the gate outright", () => {
    const report = scanSource("const a: any = 1;", "bench/probe.ts");
    const verdict = evaluateAssertions(report);
    expect(verdict.clean).toBe(false);
    expect(verdict.sites.map((entry) => entry.rule)).toEqual(["any"]);
  });

  test("each banned construct fails independently", () => {
    expect(evaluateAssertions(scanSource("const a = value as string;", "src/a.ts")).clean).toBe(false);
    expect(evaluateAssertions(scanSource("const a = <number>value;", "src/a.ts")).clean).toBe(false);
    expect(evaluateAssertions(scanSource("const a = value!;", "src/a.ts")).clean).toBe(false);
    expect(evaluateAssertions(scanSource("const a: any = 1;", "src/a.ts")).clean).toBe(false);
  });
});
