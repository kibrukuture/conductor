import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attributeFailure, classifyRetryable, runAcceptance } from "#src/agent/verify.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";
import { rejectionOf } from "#test/helpers.ts";

function root(): string {
  return mkdtempSync(join(tmpdir(), "conductor-verify-"));
}

describe("verification runner", () => {
  test("command acceptance passes and fails on exit code", async () => {
    const cwd = root();
    const pass = await runAcceptance([{ kind: "command", command: "echo hello", expectedStdout: "hello" }], {
      workspaceRoot: cwd,
    });
    expect(pass.hasPassed).toBe(true);

    const fail = await runAcceptance([{ kind: "command", command: "echo nope >&2; exit 3" }], { workspaceRoot: cwd });
    expect(fail.hasPassed).toBe(false);
    expect(mustExist(fail.results[0], "fail.results[0]").exitCode).toBe(3);
    expect(fail.isRetryable).toBe(true);
  });

  test("expected exit codes are honored", async () => {
    const cwd = root();
    const result = await runAcceptance([{ kind: "command", command: "exit 7", expectedExit: 7 }], {
      workspaceRoot: cwd,
    });
    expect(result.hasPassed).toBe(true);
  });

  test("a timeout fails the command", async () => {
    const cwd = root();
    const result = await runAcceptance([{ kind: "command", command: "sleep 5", timeoutMs: 100 }], {
      workspaceRoot: cwd,
    });
    expect(result.hasPassed).toBe(false);
    expect(mustExist(result.results[0], "result.results[0]").detail).toContain("timed out");
  });

  test("file acceptance checks existence and content", async () => {
    const cwd = root();
    writeFileSync(join(cwd, "a.txt"), "hello world");
    const pass = await runAcceptance([{ kind: "file", path: "a.txt", contains: "hello" }], { workspaceRoot: cwd });
    expect(pass.hasPassed).toBe(true);
    const fail = await runAcceptance([{ kind: "file", path: "a.txt", contains: "missing" }], { workspaceRoot: cwd });
    expect(fail.hasPassed).toBe(false);
    const absent = await runAcceptance([{ kind: "file", path: "nope.txt", contains: "anything" }], {
      workspaceRoot: cwd,
    });
    expect(absent.hasPassed).toBe(false);
    const absentOk = await runAcceptance([{ kind: "file", path: "nope.txt", exists: false }], { workspaceRoot: cwd });
    expect(absentOk.hasPassed).toBe(true);
  });

  test("path traversal is rejected", async () => {
    const cwd = root();
    const failure = await rejectionOf(
      runAcceptance([{ kind: "file", path: "../outside.txt", exists: true }], { workspaceRoot: cwd }),
    );
    expect(failure).toBeInstanceOf(ConductorError);
  });

  test("model acceptance needs a judge and records only the rubric hash", async () => {
    const cwd = root();
    const noJudge = await runAcceptance([{ kind: "model", rubric: "the diff is correct" }], { workspaceRoot: cwd });
    expect(noJudge.hasPassed).toBe(false);
    expect(noJudge.isRetryable).toBe(false);
    expect(mustExist(noJudge.results[0], "noJudge.results[0]").detail).not.toContain("the diff is correct");

    const judged = await runAcceptance([{ kind: "model", rubric: "the diff is correct" }], {
      workspaceRoot: cwd,
      judge: async () => {
        await Promise.resolve();
        return { hasPassed: true, reason: "looks right" };
      },
    });
    expect(judged.hasPassed).toBe(true);
  });

  test("a timeout kills grandchildren that hold the output pipe", async () => {
    const cwd = root();
    const started = Date.now();
    const result = await runAcceptance(
      [{ kind: "command", command: "sleep 30 & echo started; wait", timeoutMs: 300 }],
      { workspaceRoot: cwd },
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.hasPassed).toBe(false);
    expect(mustExist(result.results[0], "result.results[0]").detail).toContain("timed out");
  });

  test("a command that reads stdin does not hang", async () => {
    const cwd = root();
    const started = Date.now();
    const result = await runAcceptance([{ kind: "command", command: "read line; echo got:$line", timeoutMs: 5_000 }], {
      workspaceRoot: cwd,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.hasPassed).toBe(true);
    expect(mustExist(result.results[0], "result.results[0]").output).toContain("got:");
  });

  test("failure attribution: foreign files are not ours", () => {
    const output = "src/other/Thing.ts:10: error TS1: bad\nsrc/mine.ts:2: error TS2: worse";
    expect(attributeFailure(output, ["src/mine.ts"]).related).toBe(true);
    const foreign = attributeFailure(output, ["docs/readme.md"]);
    expect(foreign.related).toBe(false);
    expect(foreign.foreignFiles.sort()).toEqual(["src/mine.ts", "src/other/Thing.ts"]);
    expect(attributeFailure("exit 2 with no paths", ["a.ts"]).related).toBe(true);
  });

  test("the step's own test file is related even when its source changed", () => {
    const output = "test/plan-pr.test.ts:1: error: the plan did not finish";
    expect(attributeFailure(output, ["src/capabilities/truth/application/plan-finish.ts"])).toMatchObject({
      related: false,
    });
    expect(
      attributeFailure(output, ["src/capabilities/truth/application/plan-finish.ts"], ["test/plan-pr.test.ts"]),
    ).toMatchObject({ related: true });
  });

  test("missing commands are not retried", async () => {
    const cwd = root();
    const result = await runAcceptance([{ kind: "command", command: "definitely-not-a-command-xyz" }], {
      workspaceRoot: cwd,
    });
    expect(result.hasPassed).toBe(false);
    expect(classifyRetryable(result.results)).toBe(false);
  });
});
