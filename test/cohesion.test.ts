import { describe, expect, test } from "bun:test";
import { exportedConceptCount } from "#scripts/cohesion.ts";

describe("the exported concept graph", () => {
  test("one exported class with its private helper is one concept", () => {
    const source = `
      function helper(): number { return 1; }
      export class Widget { run(): number { return helper(); } }
    `;
    expect(exportedConceptCount(source)).toBe(1);
  });

  test("two unrelated exports are two concepts", () => {
    expect(exportedConceptCount("export function a() { return 1; }\nexport function b() { return 2; }")).toBe(2);
  });

  test("two exports that call each other are one concept", () => {
    expect(
      exportedConceptCount("export function a() { return b(); }\nexport function b() { return 1; }"),
    ).toBe(1);
  });

  test("a default export is a concept", () => {
    expect(exportedConceptCount("export default function main() { return 1; }")).toBe(1);
  });
});

import { fileSizeIssue } from "#scripts/structure.ts";

describe("the file-size rule", () => {
  test("300 lines is the ceiling for several concepts", () => {
    expect(fileSizeIssue(300, 5)).toBeNull();
    expect(fileSizeIssue(301, 5)).toContain("5 exported concepts");
  });

  test("one concept may reach 600, never 601", () => {
    expect(fileSizeIssue(301, 1)).toBeNull();
    expect(fileSizeIssue(600, 1)).toBeNull();
    expect(fileSizeIssue(601, 1)).toBe("over 600 lines");
  });
});
