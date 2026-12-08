import { describe, expect, test } from "bun:test";
import { countByFile, ratchet, scanSource } from "#scripts/assertions.ts";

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

  test("a single any site in any root is enough to fail an empty baseline", () => {
    const report = scanSource("const a: any = 1;", "bench/probe.ts");
    const current = countByFile(report);
    const result = ratchet({}, current, report);
    expect(result.addedFiles).toEqual(["bench/probe.ts"]);
    expect(result.increased.map((entry) => entry.rule)).toEqual(["any"]);
  });

  test("ordinary typed code has no assertions", () => {
    expect(rules("const a: number = 1; function f(x: string): string { return x; }")).toEqual([]);
  });

  test("a count above the baseline fails the ratchet", () => {
    const report = scanSource("const a = value as any; const b = value as any;", "src/a.ts");
    const current = countByFile(report);
    const result = ratchet({ "src/a.ts": { "as-cast": 1, any: 1 } }, current, report);
    expect(result.increased.map((entry) => entry.rule)).toContain("any");
    expect(result.increased).toHaveLength(4);
  });

  test("a count at or below the baseline passes and a decrease is recorded", () => {
    const report = scanSource("const a = value as string;", "src/a.ts");
    const current = countByFile(report);
    const same = ratchet({ "src/a.ts": { "as-cast": 1 } }, current, report);
    expect(same.increased).toEqual([]);
    expect(same.shrank).toEqual([]);

    const lower = ratchet({ "src/a.ts": { "as-cast": 3 } }, current, report);
    expect(lower.increased).toEqual([]);
    expect(lower.shrank).toEqual([{ file: "src/a.ts", rule: "as-cast", from: 3, to: 1 }]);
  });

  test("a new file without a baseline entry fails", () => {
    const report = scanSource("const a = value as any;", "src/new.ts");
    const current = countByFile(report);
    const result = ratchet({}, current, report);
    expect(result.addedFiles).toEqual(["src/new.ts"]);
    expect(result.increased).toHaveLength(2);
  });
});
