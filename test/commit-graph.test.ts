import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepCommitInput } from "#src/capabilities/truth/index.ts";
import { changeId, commitMessage, parseTrailers, planBranch } from "#src/capabilities/truth/index.ts";

const PLAN = "01M98PLAN";
const STEP = "01M98STEP";

const input: StepCommitInput = {
  planId: PLAN,
  stepId: STEP,
  stepKey: "verify-plan-step",
  title: "verify plan step",
  attempt: 1,
  evidenceHash: "a".repeat(64),
  acceptance: "bun test test/verify-plan-step.test.ts (exit 0)",
};

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: env ? { ...process.env, ...env } : process.env,
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
}

function repo(): string {
  const directory = mkdtempSync(join(tmpdir(), "conductor-graph-"));
  git(directory, ["init", "-q"]);
  git(directory, ["config", "user.email", "conductor@local"]);
  git(directory, ["config", "user.name", "Conductor"]);
  return directory;
}

function commit(directory: string, message: string, file: string, body: string): string {
  writeFileSync(join(directory, file), body);
  git(directory, ["add", file]);
  const messagePath = join(directory, "message.txt");
  writeFileSync(messagePath, message);
  git(directory, ["commit", "-q", "-F", messagePath]);
  return git(directory, ["rev-parse", "HEAD"]).trim();
}

describe("commit graph", () => {
  test("the plan branch is deterministic and sanitized", () => {
    expect(planBranch(PLAN)).toBe("conductor/01M98PLAN");
    expect(planBranch("../bad plan")).toBe("conductor/bad-plan");
    expect(() => planBranch("   ")).toThrow("plan id");
  });

  test("the Change-Id ignores attempt and evidence changes", () => {
    const retry = commitMessage({ ...input, attempt: 2, evidenceHash: "b".repeat(64) });
    expect(parseTrailers(retry)["Change-Id"]).toBe(parseTrailers(commitMessage(input))["Change-Id"]);
    expect(changeId(PLAN, STEP)).toMatch(/^I[0-9a-f]{40}$/);
    expect(changeId(PLAN, "other")).not.toBe(changeId(PLAN, STEP));
  });
});
