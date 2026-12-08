import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertLedgerClean,
  blindPredict,
  buildLedger,
  collectDeclarations,
  ledgerFileName,
  type NamingDeclaration,
  readLedger,
  verifyDeclaration,
  writeLedger,
} from "#scripts/naming-ledger.ts";
import { mustExist } from "#src/shared/core.ts";

function declaration(actual: string, type: string): NamingDeclaration {
  return { file: "src/demo.ts", line: 1, actual, signature: { kind: "variable", types: [type] } };
}

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "conductor-ledger-"));
}

describe("blind reader", () => {
  test("predicts from type facts alone", () => {
    expect(blindPredict({ kind: "variable", types: ["PlanRow"] }).predicted).toBe("plan");
    expect(blindPredict({ kind: "variable", types: ["SavingsAccount"] }).predicted).toBe("savingsAccount");
    expect(blindPredict({ kind: "variable", types: ["PlanRow"] }).facts).toEqual(["plan"]);
    expect(blindPredict({ kind: "variable", types: ["number"] }).predicted).toBeNull();
  });

  test("a name that carries every fact matches", () => {
    expect(verifyDeclaration(declaration("plan", "PlanRow")).verdict).toBe("match");
    expect(verifyDeclaration(declaration("loadedPlan", "PlanRow")).verdict).toBe("match");
    expect(verifyDeclaration(declaration("savingsAccount", "SavingsAccount")).verdict).toBe("match");
  });

  test("vague names disagree with the signature", () => {
    for (const [actual, type] of [
      ["data", "User"],
      ["result", "AcceptanceResult"],
      ["payload", "User"],
      ["userData", "User"],
      ["account", "SavingsAccount"],
    ] as const) {
      const entry = verifyDeclaration(declaration(actual, type));
      expect(entry.verdict).toBe("mismatch");
      expect(entry.reason.length).toBeGreaterThan(0);
    }
    expect(verifyDeclaration(declaration("userData", "User")).reason).toContain("head");
  });

  test("functions are judged from their parameter and return types", () => {
    const source = `
      interface PlanRow { status: string }
      interface StepRow { key: string }
      interface AcceptanceResult { passed: boolean }
      function loadPlan(step: StepRow): PlanRow { return { status: step.key }; }
      function handleResult(): AcceptanceResult { return { passed: true }; }
    `;
    const declarations = collectDeclarations(source, "src/demo.ts");
    const loadPlan = declarations.find((entry) => entry.actual === "loadPlan");
    const handleResult = declarations.find((entry) => entry.actual === "handleResult");
    expect(loadPlan?.signature.kind).toBe("function");
    expect(verifyDeclaration(mustExist(loadPlan, "loadPlan")).verdict).toBe("match");
    expect(verifyDeclaration(mustExist(handleResult, "handleResult")).verdict).toBe("mismatch");
  });

  test("a declaration with no useful type is unpredictable, not failed", () => {
    const entry = verifyDeclaration(declaration("count", "number"));
    expect(entry.verdict).toBe("unpredictable");
    expect(entry.predicted).toBeNull();
  });
});

describe("naming ledger", () => {
  test("collects variables, parameters and functions with their facts", () => {
    const source = `
      interface PlanRow { status: string }
      const plan: PlanRow = { status: "ready" };
      function updatePlan(planRow: PlanRow): PlanRow {
        return planRow;
      }
    `;
    const declarations = collectDeclarations(source, "src/demo.ts");
    expect(declarations.map((entry) => entry.actual)).toEqual(["plan", "planRow", "updatePlan"]);
    expect(declarations.every((entry) => entry.file === "src/demo.ts")).toBe(true);
  });

  test("builds a per-step ledger with a verdict summary", () => {
    const ledger = buildLedger(
      "naming-ledger",
      [declaration("plan", "PlanRow"), declaration("data", "User"), declaration("count", "number")],
      1_700_000_000_000,
    );
    expect(ledger.entries).toHaveLength(3);
    expect(ledger.summary).toEqual({ match: 1, mismatch: 1, unpredictable: 1 });
    expect(ledger.generatedAt).toBe(new Date(1_700_000_000_000).toISOString());
  });

  test("writes and reads a ledger round trip", () => {
    const directory = workspace();
    const ledger = buildLedger("naming-ledger", [declaration("plan", "PlanRow")]);
    const path = writeLedger(directory, ledger);
    expect(path).toBe(join(directory, "naming-ledger.json"));
    const reread = readLedger(path);
    expect(reread.ok).toBe(true);
    if (!reread.ok) return;
    expect(reread.ledger.step).toBe("naming-ledger");
    expect(reread.ledger.entries[0]?.actual).toBe("plan");
    expect(reread.ledger.summary.match).toBe(1);
  });

  test("a malformed or missing ledger is reported, not trusted", () => {
    const directory = workspace();
    const isMissing = readLedger(join(directory, "nope.json"));
    expect(isMissing.ok).toBe(false);

    const bad = join(directory, "bad.json");
    writeFileSync(bad, JSON.stringify({ step: "x", generatedAt: "now", entries: [{ file: "a" }] }));
    const result = readLedger(bad);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("entry 0");

    const notJson = join(directory, "not.json");
    writeFileSync(notJson, "{");
    expect(readLedger(notJson).ok).toBe(false);
  });

  test("step names cannot escape the ledger directory", () => {
    expect(ledgerFileName("../../../etc/passwd")).toBe("etc-passwd.json");
    expect(ledgerFileName("step 1 / ui")).toBe("step-1-ui.json");
    expect(() => ledgerFileName("   ")).toThrow("non-empty");
  });

  test("a ledger with a mismatch fails, a clean one passes", () => {
    const dirty = buildLedger("x", [declaration("data", "User")]);
    expect(() => assertLedgerClean(dirty)).toThrow("1 declarations disagree");
    const clean = buildLedger("x", [declaration("plan", "PlanRow")]);
    expect(() => assertLedgerClean(clean)).not.toThrow();
    const file = writeLedger(workspace(), clean);
    expect(readFileSync(file, "utf8")).toContain('"verdict": "match"');
  });
});
