import { describe, expect, test } from "bun:test";
import { checkFileName, headNoun, lintSource, tokenize } from "../scripts/naming-rules";

function rules(source: string, file = "policy.ts"): string[] {
  return lintSource(source, { file }).map((violation) => violation.rule);
}

function messages(source: string, file = "policy.ts"): string[] {
  return lintSource(source, { file }).map((violation) => violation.message);
}

describe("naming gate", () => {
  test("banned filler names are rejected, including userData", () => {
    for (const source of [
      "const data = 1;",
      "const result = compute();",
      "const payload = read();",
      "const userData = { id: 1 };",
    ]) {
      expect(rules(source)).toContain("banned-name");
    }
    expect(messages("const userData = { id: 1 };").join("\n")).toContain('"data"');
  });

  test("a function that carries a filler word is rejected", () => {
    expect(rules("function loadData() { return 1; }")).toContain("banned-name");
    expect(rules("function handleResult() { return 1; }")).toContain("banned-name");
  });

  test("a head noun outside the glossary vocabulary is rejected", () => {
    expect(rules("const frobnicator = 1;")).toContain("unknown-head");
    expect(messages("const frobnicator = 1;").join("\n")).toContain("frobnicator");
    expect(rules("const stepCount = 1;")).not.toContain("unknown-head");
  });

  test("a name must carry the distinguishing fact of its type", () => {
    const source = `
      interface SavingsAccount { balance: number }
      const account: SavingsAccount = { balance: 0 };
    `;
    expect(rules(source)).toContain("specificity");
    expect(messages(source).join("\n")).toContain("savings");
    expect(
      rules(`
        interface PlanRow { status: string }
        const plan: PlanRow = { status: "ready" };
      `),
    ).not.toContain("specificity");
  });

  test("siblings distinguished only by an ordinal are rejected", () => {
    const source = `
      interface PlanRow { status: string }
      const firstPlan: PlanRow = { status: "a" };
      const secondPlan: PlanRow = { status: "b" };
    `;
    const violations = lintSource(source, { file: "siblings.ts" });
    expect(violations.filter((violation) => violation.rule === "sibling")).toHaveLength(2);
    expect(violations.map((violation) => violation.message).join("\n")).toContain("ordinal is not a fact");
  });

  test("case rules cover variables, functions, types and file names", () => {
    expect(rules("const some_name = 1;")).toContain("case");
    expect(rules("function LoadPlan() { return 1; }")).toContain("case");
    expect(rules("interface lower_name { x: number }")).toContain("case");
    expect(checkFileName("src/UserData.ts")?.rule).toBe("filename");
    expect(checkFileName("src/user-data.ts")).toBeNull();
    expect(checkFileName("src/index.ts")).toBeNull();
  });

  test("well-named code passes every rule", () => {
    const source = `
      interface PlanRow { status: string }
      const plan: PlanRow = { status: "ready" };
      const stepCount = 3;
      function loadPlan(): PlanRow {
        return plan;
      }
      const activePlan = loadPlan();
      if (!activePlan) throw new Error("no plan");
    `;
    expect(lintSource(source, { file: "plans/plan-loader.ts" })).toEqual([]);
  });

  test("tokens split camelCase and snake_case and singularize heads", () => {
    expect(tokenize("userData")).toEqual(["user", "data"]);
    expect(tokenize("pending_plan_steps")).toEqual(["pending", "plan", "steps"]);
    expect(headNoun(tokenize("pendingPlanSteps"))).toBe("step");
    expect(headNoun(tokenize("statuses"))).toBe("status");
    expect(headNoun(tokenize("stepIndex"))).toBe("index");
  });
});
