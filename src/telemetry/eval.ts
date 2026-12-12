import { classify } from "#src/agent/classifier.ts";
import { parsePlanProposal, validateProposal } from "#src/agent/planner.ts";
import { asRecord, ConductorError, stringList } from "#src/shared/core.ts";

export interface EvalExpectation {
  decision?: string;
  minScore?: number;
  maxScore?: number;
  stepKeys?: string[];
}

export interface EvalCase {
  name: string;
  request: string;
  expect: EvalExpectation;
}

export interface EvalResult {
  name: string;
  hasPassed: boolean;
  reasons: string[];
  actual: { decision?: string; score?: number; stepKeys?: string[] };
}

/** Validates an untrusted case file before it is used. */
export function parseEvalCases(cases: unknown): EvalCase[] {
  if (!Array.isArray(cases)) throw new ConductorError("invalid_input", "eval cases must be an array");
  return cases.map((raw, index) => {
    const entry = asRecord(raw);
    if (!entry) {
      throw new ConductorError("invalid_input", `case ${index} must be an object`);
    }
    if (typeof entry["name"] !== "string" || !entry["name"].trim()) {
      throw new ConductorError("invalid_input", `case ${index} needs a name`);
    }
    if (typeof entry["request"] !== "string" || !entry["request"].trim()) {
      throw new ConductorError("invalid_input", `case ${entry["name"]} needs a request`);
    }
    const expectRecord = asRecord(entry["expect"]);
    if (!expectRecord) {
      throw new ConductorError("invalid_input", `case ${entry["name"]} needs an expect object`);
    }
    const stepKeys = stringList(expectRecord["stepKeys"]);
    const expected: EvalExpectation = {
      ...(typeof expectRecord["decision"] === "string" ? { decision: expectRecord["decision"] } : {}),
      ...(typeof expectRecord["minScore"] === "number" ? { minScore: expectRecord["minScore"] } : {}),
      ...(typeof expectRecord["maxScore"] === "number" ? { maxScore: expectRecord["maxScore"] } : {}),
      ...(stepKeys === null ? {} : { stepKeys }),
    };
    return { name: entry["name"], request: entry["request"], expect: expected };
  });
}

export function runClassifierEval(cases: EvalCase[]): EvalResult[] {
  return cases.map((testCase) => {
    const actual = classify(testCase.request);
    const reasons: string[] = [];
    if (testCase.expect.decision && actual.decision !== testCase.expect.decision) {
      reasons.push(`decision ${actual.decision} != ${testCase.expect.decision}`);
    }
    if (testCase.expect.minScore !== undefined && actual.score < testCase.expect.minScore) {
      reasons.push(`score ${actual.score} < ${testCase.expect.minScore}`);
    }
    if (testCase.expect.maxScore !== undefined && actual.score > testCase.expect.maxScore) {
      reasons.push(`score ${actual.score} > ${testCase.expect.maxScore}`);
    }
    return {
      name: testCase.name,
      hasPassed: reasons.length === 0,
      reasons,
      actual: { decision: actual.decision, score: actual.score },
    };
  });
}

export function runProposalEval(cases: EvalCase[]): EvalResult[] {
  return cases.map((testCase) => {
    try {
      const proposal = parsePlanProposal(testCase.request);
      validateProposal(proposal);
      const stepKeys = proposal.steps.map((step) => step.key);
      const reasons: string[] = [];
      if (testCase.expect.stepKeys && JSON.stringify(stepKeys) !== JSON.stringify(testCase.expect.stepKeys)) {
        reasons.push(`step keys ${JSON.stringify(stepKeys)} != ${JSON.stringify(testCase.expect.stepKeys)}`);
      }
      return { name: testCase.name, hasPassed: reasons.length === 0, reasons, actual: { stepKeys } };
    } catch (error) {
      return {
        name: testCase.name,
        hasPassed: false,
        reasons: [error instanceof Error ? error.message : String(error)],
        actual: {},
      };
    }
  });
}

export function scoreOutcomes(outcomes: EvalResult[]): string {
  const hasPassed = outcomes.filter((outcome) => outcome.hasPassed).length;
  return `${hasPassed}/${outcomes.length}`;
}
