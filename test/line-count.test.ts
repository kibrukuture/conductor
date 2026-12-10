import { describe, expect, test } from "bun:test";
import { lineCount } from "#scripts/line-count.ts";

describe("the line count", () => {
  test("a trailing newline ends the last line, it does not add one", () => {
    expect(lineCount("")).toBe(0);
    expect(lineCount("a")).toBe(1);
    expect(lineCount("a\n")).toBe(1);
    expect(lineCount("a\nb")).toBe(2);
    expect(lineCount("a\nb\n")).toBe(2);
    expect(lineCount("\n")).toBe(1);
  });

  test("the boundary is exact, not off by one", () => {
    expect(lineCount(`${"x\n".repeat(299)}x\n`)).toBe(300);
    expect(lineCount(`${"x\n".repeat(299)}x\nx\n`)).toBe(301);
  });
});
