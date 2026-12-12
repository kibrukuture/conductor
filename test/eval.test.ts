import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CliContext, runCli } from "#src/app/cli.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { parseEvalCases, runClassifierEval, runProposalEval, scoreOutcomes } from "#src/telemetry/eval.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const fixturePath = join(process.cwd(), "bench/evals/classifier.json");
const fixture = () => parseEvalCases(JSON.parse(readFileSync(fixturePath, "utf8")));

describe("eval harness", () => {
  test("the classifier fixture passes", () => {
    const results = runClassifierEval(fixture());
    expect(results.every((result) => result.hasPassed)).toBe(true);
    expect(scoreOutcomes(results)).toBe(`${results.length}/${results.length}`);
  });

  test("a wrong expectation fails and names the case", () => {
    const cases = fixture();
    cases[6] = { ...mustExist(cases[6], "cases[6]"), expect: { decision: "propose" } }; // "hi"
    const results = runClassifierEval(cases);
    const failed = results.filter((result) => !result.hasPassed);
    expect(failed.length).toBe(1);
    expect(mustExist(failed[0], "failed[0]").name).toBe("small talk is ephemeral");
    expect(mustExist(failed[0], "failed[0]").reasons[0]).toContain("ephemeral");
  });

  test("a malformed case file throws", () => {
    expect(() => parseEvalCases({})).toThrow(/array/);
    expect(() => parseEvalCases([{ name: "x" }])).toThrow(/request/);
    expect(() => parseEvalCases([{ name: "x", request: "y" }])).toThrow(/expect/);
  });

  test("the proposal runner checks step keys", () => {
    const reply = `\`\`\`json\n${JSON.stringify({
      title: "t",
      goal: "g",
      steps: [
        { key: "a", title: "a", description: "d", acceptance: [{ kind: "command", command: "true" }] },
        {
          key: "b",
          title: "b",
          description: "d",
          acceptance: [{ kind: "command", command: "true" }],
          dependsOn: ["a"],
        },
      ],
    })}\n\`\`\``;
    const ok = runProposalEval([{ name: "valid", request: reply, expect: { stepKeys: ["a", "b"] } }]);
    expect(mustExist(ok[0], "ok[0]").hasPassed).toBe(true);
    const wrong = runProposalEval([{ name: "wrong", request: reply, expect: { stepKeys: ["b"] } }]);
    expect(mustExist(wrong[0], "wrong[0]").hasPassed).toBe(false);
    const garbage = runProposalEval([{ name: "garbage", request: "no plan", expect: {} }]);
    expect(mustExist(garbage[0], "garbage[0]").hasPassed).toBe(false);
  });

  test("the CLI exits 0 on a passing fixture and 1 on a failing one", async () => {
    const ctx = makeCtx();
    const output: string[] = [];
    const cli: CliContext = {
      conductor: ctx.conductor,
      config: DEFAULT_CONFIG,
      db: ctx.db,
      out: (text) => output.push(text),
      err: (text) => output.push(text),
    };
    expect(await runCli(["eval", "--file", fixturePath], cli)).toBe(0);
    expect(output.join("\n")).toContain("score:");
    const bad = join(ctx.root, "bad.json");
    writeFileSync(bad, JSON.stringify([{ name: "bad", request: "hi", expect: { decision: "propose" } }]));
    output.length = 0;
    expect(await runCli(["eval", "--file", bad], cli)).toBe(1);
    expect(output.join("\n")).toContain("FAIL bad");
  });
});
