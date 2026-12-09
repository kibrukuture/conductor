import { describe, expect, test } from "bun:test";
import {
  type ManifestPlan,
  type ProgramManifest,
  parseManifest,
} from "#src/capabilities/plans/application/graph-manifest.ts";
import { mustExist } from "#src/shared/core.ts";

const PLAN_A: ManifestPlan = {
  key: "a",
  title: "A",
  goal: "a",
  cohort: "core",
  isolation: "own-worktree" as const,
  priority: 1,
  dependsOnPlans: [],
  surfaces: ["src/a.ts"],
  steps: [
    {
      key: "s1",
      title: "s1",
      description: "s1",
      acceptance: [{ kind: "command" as const, command: "bun test test/a.test.ts" }],
    },
  ],
};

const PLAN_B: ManifestPlan = {
  key: "b",
  title: "B",
  goal: "b",
  cohort: "core",
  isolation: "own-worktree" as const,
  priority: 2,
  dependsOnPlans: ["a"],
  surfaces: ["src/b.ts"],
  steps: [
    {
      key: "s1",
      title: "s1",
      description: "s1",
      acceptance: [{ kind: "command" as const, command: "bun test test/b.test.ts" }],
    },
  ],
};

const VALID: ProgramManifest = {
  program: "test",
  goal: "test",
  plans: [PLAN_A, PLAN_B],
};

function manifestWith(plans: ProgramManifest["plans"]): ProgramManifest {
  return { ...VALID, plans };
}

function kinds(input: unknown): string[] {
  const result = parseManifest(input);
  return result.ok ? [] : result.problems.map((problem) => problem.kind);
}

describe("parseManifest", () => {
  test("accepts a valid manifest", () => {
    expect(parseManifest(VALID).ok).toBe(true);
  });

  test("rejects a duplicate plan key", () => {
    expect(kinds(manifestWith([PLAN_A, { ...PLAN_B, key: "a" }]))).toContain("duplicate-key");
  });

  test("rejects a missing dependency", () => {
    expect(kinds(manifestWith([PLAN_A, { ...PLAN_B, dependsOnPlans: ["missing"] }]))).toContain("missing-dependency");
  });

  test("rejects a cycle", () => {
    expect(
      kinds(
        manifestWith([
          { ...PLAN_A, dependsOnPlans: ["b"] },
          { ...PLAN_B, dependsOnPlans: ["a"] },
        ]),
      ),
    ).toContain("cycle");
  });

  test("rejects a plan with no steps", () => {
    expect(kinds(manifestWith([{ ...PLAN_A, steps: [] }, PLAN_B]))).toContain("no-steps");
  });

  test("rejects a step with no strong acceptance", () => {
    const weak = mustExist(PLAN_A.steps[0], "PLAN_A.steps[0]");
    const plan = {
      ...PLAN_A,
      steps: [{ ...weak, acceptance: [{ kind: "command" as const, command: "grep foo src/a.ts" }] }],
    };
    expect(kinds(manifestWith([plan, PLAN_B]))).toContain("weak-acceptance");
  });

  test("rejects two plans that share a surface without an edge", () => {
    expect(kinds(manifestWith([PLAN_A, { ...PLAN_B, dependsOnPlans: [], surfaces: ["src/a.ts"] }]))).toContain(
      "same-surface",
    );
  });

  test("rejects a malformed manifest", () => {
    expect(kinds({})).toContain("shape");
  });
});
