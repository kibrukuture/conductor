import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { classify } from "#src/agent/classifier.ts";
import { parsePlanProposal } from "#src/agent/planner.ts";
import { resolvePermission } from "#src/agent/policy.ts";
import { attributeFailure } from "#src/agent/verify.ts";
import { sanitizeFtsQuery } from "#src/engine/domain.ts";
import { ConductorError } from "#src/shared/core.ts";

// Properties, not examples: random inputs must never crash or violate a rule.
describe("properties", () => {
  test("classify always returns a bounded score and a known decision", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const result = classify(text);
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(100);
        expect(["ephemeral", "ask", "propose", "attached", "disabled"]).toContain(result.decision);
      }),
      { numRuns: 500 },
    );
  });

  test("sanitizeFtsQuery never throws and never leaves an unbalanced quote", () => {
    fc.assert(
      fc.property(fc.string(), fc.constantFrom("AND", "OR" as const), (text, operator) => {
        const result = sanitizeFtsQuery(text, operator);
        expect((result.match(/"/g) ?? []).length % 2).toBe(0);
      }),
      { numRuns: 500 },
    );
  });

  test("no path with a parent segment is ever auto-approved", () => {
    fc.assert(
      fc.property(fc.string(), fc.constantFrom("safe", "all" as const), (rest, mode) => {
        const path = `../${rest}`;
        const verdict = resolvePermission({ kind: "write", path }, mode);
        expect(verdict.action).not.toBe("approve");
      }),
      { numRuns: 500 },
    );
  });

  test("a default-branch push is never approved in any mode", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("main", "master", "default"),
        fc.constantFrom("safe", "all", "ask" as const),
        (branch, mode) => {
          expect(resolvePermission({ kind: "shell", command: `git push origin ${branch}` }, mode).action).toBe("deny");
        },
      ),
      { numRuns: 100 },
    );
  });

  test("parsePlanProposal either returns a proposal or throws a ConductorError", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        try {
          const proposal = parsePlanProposal(text);
          expect(typeof proposal.title).toBe("string");
        } catch (error) {
          expect(error).toBeInstanceOf(ConductorError);
        }
      }),
      { numRuns: 500 },
    );
  });

  test("attributeFailure never throws and is symmetric on empty input", () => {
    fc.assert(
      fc.property(fc.string(), fc.array(fc.string()), (output, changed) => {
        const attribution = attributeFailure(output, changed);
        expect(typeof attribution.related).toBe("boolean");
        expect(attribution.related || attribution.foreignFiles.length > 0).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});
