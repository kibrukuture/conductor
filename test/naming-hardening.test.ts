import { describe, expect, test } from "bun:test";
import { lintSource } from "#scripts/naming-rules.ts";

/** Only the new rules are asserted here; head vocabulary is covered elsewhere. */
function named(source: string, rule: string): string[] {
  return lintSource(source, { file: "src/probe.ts" })
    .filter((violation) => violation.rule === rule)
    .map((violation) => violation.name);
}

function messages(source: string, rule: string): string[] {
  return lintSource(source, { file: "src/probe.ts" })
    .filter((violation) => violation.rule === rule)
    .map((violation) => violation.message);
}

describe("boolean prefixes", () => {
  test("a boolean without a question prefix is reported", () => {
    expect(named("const enabled = true;", "boolean-prefix")).toEqual(["enabled"]);
    expect(messages("const enabled = true;", "boolean-prefix")[0]).toContain("is/has/can/should");
  });

  test("a prefixed boolean passes", () => {
    expect(named("const isEnabled = true;", "boolean-prefix")).toEqual([]);
    expect(named("const hasLease = true;", "boolean-prefix")).toEqual([]);
    expect(named("function f(canRetry: boolean) { return canRetry; }", "boolean-prefix")).toEqual([]);
  });

  test("an object with a boolean inside is not a boolean", () => {
    expect(named("const options = { visible: true };", "boolean-prefix")).toEqual([]);
  });
});

describe("unit suffixes", () => {
  test("a bare time name is reported", () => {
    expect(named("const timeout = 5;", "unit-suffix")).toEqual(["timeout"]);
    expect(named("const duration = 9;", "unit-suffix")).toEqual(["duration"]);
  });

  test("a unit in the name passes, and a ratio is not a time", () => {
    expect(named("const timeoutMs = 5;", "unit-suffix")).toEqual([]);
    expect(named("const deadlineAt = 5;", "unit-suffix")).toEqual([]);
    expect(named("const latencyFactor = 2;", "unit-suffix")).toEqual([]);
  });
});

describe("plural collections", () => {
  test("an array with a singular head is reported", () => {
    expect(named("const step: string[] = [];", "plural-collection")).toEqual(["step"]);
  });

  test("a plural or a collection head passes", () => {
    expect(named("const steps: string[] = [];", "plural-collection")).toEqual([]);
    expect(named("const queue: string[] = [];", "plural-collection")).toEqual([]);
    expect(named("const criteria: string[] = [];", "plural-collection")).toEqual([]);
  });
});

describe("symmetric pairs", () => {
  test("start paired with end is reported", () => {
    expect(named("function startRun() {}\nfunction endRun() {}", "asymmetric-pair")).toEqual(["endRun"]);
  });

  test("start with finish passes, and one side alone is not a pair", () => {
    expect(named("function startRun() {}\nfunction finishRun() {}", "asymmetric-pair")).toEqual([]);
    expect(named("function begin() { return 1; }", "asymmetric-pair")).toEqual([]);
  });

  test("begin mixed with finish is reported", () => {
    expect(named("function begin() { return 1; }\nfunction finish() { return 2; }", "asymmetric-pair")).toEqual([
      "begin",
    ]);
  });
});

describe("operations without an object", () => {
  test("a lone handle/process/manage is reported", () => {
    expect(named("function handle() { return 1; }", "banned-head")).toEqual(["handle"]);
    expect(named("function process() { return 1; }", "banned-head")).toEqual(["process"]);
  });

  test("naming the object passes", () => {
    expect(named("function handleMcpMessage() { return 1; }", "banned-head")).toEqual([]);
    expect(named("function processOutbox() { return 1; }", "banned-head")).toEqual([]);
  });
});
