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
    expect(exportedConceptCount("export function a() { return b(); }\nexport function b() { return 1; }")).toBe(1);
  });

  test("a default export is a concept", () => {
    expect(exportedConceptCount("export default function main() { return 1; }")).toBe(1);
  });
});

describe("structure is measured by concepts, not lines", () => {
  test("a long source with one concept has one exported concept", () => {
    const filler = Array.from({ length: 4000 }, (_, index) => `const line${index} = ${index};`).join("\n");
    const source = `${filler}\nexport function createPlan() { return 1; }\n`;
    expect(exportedConceptCount(source)).toBe(1);
  });
});
