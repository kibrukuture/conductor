import { describe, expect, test } from "bun:test";
import {
  CHECK_RULES,
  formatFindings,
  RIGHT_CODE,
  runConductorCheck,
  SOURCE_RULES,
} from "#src/capabilities/enforcement/index.ts";
import { fixtureRepo, scanSyntax } from "#test/enforcement-fixtures.ts";

const SOURCE_IDS = new Set<string>(Object.values(SOURCE_RULES).map((rule) => rule.id));
const EVERY_ID = new Set<string>([...SOURCE_IDS, ...Object.values(CHECK_RULES).map((rule) => rule.id)]);
const idsIn = (source: string) => scanSyntax(source, "src/a.ts").map((finding) => finding.ruleId);

describe("the example next to a finding", () => {
  for (const [ruleId, { wrong, right }] of Object.entries(RIGHT_CODE)) {
    test(`${ruleId}: the wrong side breaks the rule, the right side breaks none`, () => {
      expect(EVERY_ID.has(ruleId)).toBe(true);
      if (SOURCE_IDS.has(ruleId)) expect(idsIn(wrong)).toContain(ruleId);
      expect(idsIn(right)).toEqual([]);
    });
  }

  test("a rule that needs types refuses the wrong side in a real project and takes the right one", () => {
    const start = `import { z } from "zod";
const personSchema = z.object({ name: z.string() });
type Person = z.infer<typeof personSchema>;
interface Price { readonly cents: number; readonly currency: string }
const byPrice = (a: Price, b: Price): number => a.cents - b.cents;
const send = async (id: string): Promise<string> => id;
`;
    const filesOf = (side: "wrong" | "right"): Record<string, string> => {
      const code = (ruleId: string) => RIGHT_CODE[ruleId]?.[side] ?? "";
      const bodies = [
        `export function person(text: string): Person { ${code("CTS-ANY-LEAK")} return person; }`,
        `export async function all(ids: readonly string[]): Promise<void> { ${code("CTS-FORGOTTEN-PROMISE")} }`,
        `export function limitOf(wanted?: number): number { ${code("CTS-NUMBER-CONDITION")} return limit; }`,
        `export function cheapest(prices: Price[]): Price | undefined { ${code("CTS-CHANGED-INPUT")} }`,
        `export function textOf(price: Price): string { ${code("CTS-OBJECT-TEXT")} return text; }`,
        `export function openCount(state: "open" | "closed"): number | undefined { ${code("CTS-OPEN-SWITCH")} }`,
      ];
      return Object.fromEntries(bodies.map((body, index) => [`src/part-${index}.ts`, `${start}${body}\n`]));
    };
    const manifest = JSON.stringify({ name: "x", dependencies: { zod: "^4.0.0" } });
    const idsOf = (side: "wrong" | "right") =>
      new Set(
        runConductorCheck(fixtureRepo({ "package.json": manifest, ...filesOf(side) })).diagnostics.map(
          (one) => one.ruleId,
        ),
      );
    // Each file holds all the helpers and uses some, and nothing imports it: that is this test's doing.
    const own = new Set(["CTS-TSC-6133", "CTS-TSC-6196", "CTS-UNUSED-EXPORT", "CTS-COPIED-FUNCTION"]);
    const typed = ["ANY-LEAK", "FORGOTTEN-PROMISE", "NUMBER-CONDITION", "CHANGED-INPUT", "OBJECT-TEXT", "OPEN-SWITCH"];
    const wrongIds = idsOf("wrong");
    for (const name of typed) expect(wrongIds).toContain(`CTS-${name}`);
    expect([...idsOf("right")].filter((ruleId) => !own.has(ruleId))).toEqual([]);
  }, 60_000);
});

test("the same mistake stands together: each place with its line, the way out once", () => {
  const finding = (file: string, code: string) => ({
    ruleId: "CTS-IDLE-LINE",
    file,
    line: 7,
    column: 3,
    message: "does nothing",
    fixRecipe: "Finish it.",
    code,
  });
  expect(formatFindings([finding("src/a.ts", "  stop;"), finding("src/b.ts", "  go;")])).toBe(
    [
      "src/a.ts:7:3 CTS-IDLE-LINE does nothing",
      "  7 | stop;",
      "      ^",
      "src/b.ts:7:3 CTS-IDLE-LINE does nothing",
      "  7 | go;",
      "      ^",
      "  fix: Finish it.",
      "  not this: close;",
      "  but this: close();",
    ].join("\n"),
  );
});
