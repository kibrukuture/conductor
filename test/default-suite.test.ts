import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { defaultTestFiles, findProofTests, HEAVY_TEST_FILES, runCheck } from "#scripts/default-suite.ts";

describe("default suite gate", () => {
  test("the heavy list partitions the test tree with no overlap or gap", () => {
    const all = readdirSync(join(process.cwd(), "test"))
      .filter((name) => name.endsWith(".test.ts"))
      .sort()
      .map((name) => `test/${name}`);
    const heavy = [...HEAVY_TEST_FILES].sort();
    expect(new Set(heavy).size).toBe(heavy.length);
    expect([...defaultTestFiles(process.cwd()), ...heavy].sort()).toEqual(all);
  });

  test("check runs the default pass and then the heavy pass", async () => {
    const calls: string[] = [];
    const code = await runCheck(
      () => {
        calls.push("default");
        return Promise.resolve(0);
      },
      () => {
        calls.push("heavy");
        return Promise.resolve(0);
      },
    );
    expect(code).toBe(0);
    expect(calls).toEqual(["default", "heavy"]);
  });

  test("check stops before the heavy pass when the default pass fails", async () => {
    const calls: string[] = [];
    const code = await runCheck(
      () => {
        calls.push("default");
        return Promise.resolve(1);
      },
      () => {
        calls.push("heavy");
        return Promise.resolve(0);
      },
    );
    expect(code).toBe(1);
    expect(calls).toEqual(["default"]);
  });

  test("check fails when the heavy pass fails", async () => {
    const calls: string[] = [];
    const code = await runCheck(
      () => {
        calls.push("default");
        return Promise.resolve(0);
      },
      () => {
        calls.push("heavy");
        return Promise.resolve(1);
      },
    );
    expect(code).toBe(1);
    expect(calls).toEqual(["default", "heavy"]);
  });

  test("a test that drives a real browser or sandbox is refused; a proof belongs in test/proofs", () => {
    const launch = ["chromium", "launch();\n"].join(".");
    const findings = findProofTests([
      { path: "fixture/browser.test.ts", text: launch },
      { path: "fixture/plain.test.ts", text: "expect(1).toBe(1);\n" },
    ]);
    expect(findings).toEqual(["fixture/browser.test.ts"]);
  });
});
