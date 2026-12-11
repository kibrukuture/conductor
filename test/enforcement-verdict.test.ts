import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { runCli } from "#src/app/cli/run.ts";
import {
  type CheckDiagnostic,
  type CheckState,
  isPassingState,
  stateOfDiagnostics,
} from "#src/capabilities/enforcement/index.ts";
import { classifyCheckFailure } from "#src/capabilities/plans/index.ts";
import { CLEAN_SOURCE, fixtureRepo } from "#test/enforcement-fixtures.ts";

const STATES: readonly CheckState[] = ["compliant", "noncompliant", "unverified", "error"];

function finding(ruleId: string): CheckDiagnostic {
  return { ruleId, file: "a.ts", line: 1, column: 1, message: "m", fixRecipe: "f" };
}

const diagnosticSchema = z.object({
  ruleId: z.string(),
  file: z.string(),
  line: z.number().int(),
  column: z.number().int(),
  message: z.string(),
  fixRecipe: z.string(),
});

const verdictSchema = z.object({
  state: z.enum(["compliant", "noncompliant", "unverified", "error"]),
  diagnostics: z.array(diagnosticSchema),
  treeHash: z.string().nullable(),
  checkerVersion: z.string(),
  durationMs: z.number(),
});

describe("the check verdict", () => {
  test("only compliant passes", () => {
    expect(STATES.filter(isPassingState)).toEqual(["compliant"]);
  });

  test("an error finding wins over unverified, which wins over a rule finding", () => {
    expect(stateOfDiagnostics([])).toBe("compliant");
    expect(stateOfDiagnostics([finding("CTS-AS")])).toBe("noncompliant");
    expect(stateOfDiagnostics([finding("CTS-AS"), finding("CTS-DIRTY-TREE")])).toBe("unverified");
    expect(stateOfDiagnostics([finding("CTS-DIRTY-TREE"), finding("CTS-CHECKER-FAILED")])).toBe("error");
  });

  test("a checker error retries once, everything else blocks at once", () => {
    expect(classifyCheckFailure("error", 1)).toBe("transient");
    expect(classifyCheckFailure("error", 2)).toBe("deterministic");
    expect(classifyCheckFailure("noncompliant", 1)).toBe("deterministic");
    expect(classifyCheckFailure("unverified", 1)).toBe("deterministic");
  });
});

describe("conductor check", () => {
  async function check(args: readonly string[]): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    const code = await runCli(["check", ...args], { out: (text) => lines.push(text) });
    return { code, text: lines.join("\n") };
  }

  test("--json is a verdict the schema decodes, and compliant exits 0", async () => {
    const root = fixtureRepo({ "src/settings.ts": CLEAN_SOURCE });
    const { code, text } = await check([root, "--json"]);
    expect(code).toBe(0);
    expect(verdictSchema.parse(JSON.parse(text)).state).toBe("compliant");
  });

  test("a finding exits 1 and prints file:line:col, rule and fix", async () => {
    const root = fixtureRepo({ "src/settings.ts": "export const port = JSON.parse('3') as number;\n" });
    const { code, text } = await check([root]);
    expect(code).toBe(1);
    expect(text).toContain("conductor check noncompliant");
    expect(text).toContain("src/settings.ts:1:21 CTS-AS");
    expect(text).toContain("fix: Decode unknown data with a schema");
  });
});
