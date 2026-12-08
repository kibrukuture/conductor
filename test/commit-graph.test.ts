import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommitRecord, StepCommitInput } from "#src/capabilities/truth/index.ts";
import {
  autosquashArgs,
  changeId,
  commitMessage,
  fixupArgs,
  fixupMessage,
  isFixup,
  parseTrailers,
  planBranch,
  validateCommit,
  validateGateChanges,
  validateHistory,
} from "#src/capabilities/truth/index.ts";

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

  test("the message carries every required trailer", () => {
    const message = commitMessage(input);
    expect(message).toContain(`conductor(step ${STEP}): verify plan step`);
    expect(message).toContain("Conductor-Plan: 01M98PLAN");
    expect(message).toContain("Conductor-Step: 01M98STEP");
    expect(message).toContain("Conductor-Attempt: 1");
    expect(message).toContain(`Conductor-Evidence: sha256:${"a".repeat(64)}`);
    expect(parseTrailers(message)["Change-Id"]).toBe(changeId(PLAN, STEP));
    expect(validateCommit(message, PLAN)).toEqual([]);
  });

  test("the Change-Id ignores attempt and evidence changes", () => {
    const retry = commitMessage({ ...input, attempt: 2, evidenceHash: "b".repeat(64) });
    expect(parseTrailers(retry)["Change-Id"]).toBe(parseTrailers(commitMessage(input))["Change-Id"]);
    expect(changeId(PLAN, STEP)).toMatch(/^I[0-9a-f]{40}$/);
    expect(changeId(PLAN, "other")).not.toBe(changeId(PLAN, STEP));
  });

  test("a broken trailer block is rejected", () => {
    const isMissing = commitMessage(input).replace("Change-Id: ", "Change-Ref: ");
    expect(validateCommit(isMissing)).toContain("missing trailer Change-Id");
    const malformed = commitMessage(input).replace(changeId(PLAN, STEP), "Iabc");
    expect(validateCommit(malformed).join("\n")).toContain("malformed Change-Id");
    expect(validateCommit(commitMessage(input), "other-plan").join("\n")).toContain("expected other-plan");
  });

  test("history needs one commit per step, and fixups are not steps", () => {
    const first = commitMessage(input);
    const second = commitMessage({ ...input, stepId: "01M98STEP2", stepKey: "second", title: "second" });
    const records: CommitRecord[] = [
      { sha: "a", message: first },
      { sha: "b", message: second },
    ];
    expect(validateHistory(records, PLAN)).toEqual([]);
    const duplicate: CommitRecord[] = [...records, { sha: "c", message: first }];
    expect(validateHistory(duplicate, PLAN).map((entry) => entry.issue)).toContain(`duplicate commit for step ${STEP}`);
    const fixup: CommitRecord = { sha: "d", message: fixupMessage(first) };
    expect(isFixup(fixup.message)).toBe(true);
    expect(validateHistory([{ sha: "a", message: first }, fixup], PLAN)).toEqual([]);
  });

  test("fixup and autosquash arguments are the git commands", () => {
    expect(fixupArgs("abc")).toEqual(["commit", "--fixup", "abc"]);
    expect(autosquashArgs("base")).toEqual(["rebase", "--autosquash", "--interactive", "base"]);
    expect(fixupMessage("subject\n\nbody")).toBe("fixup! subject");
    expect(() => fixupMessage("")).toThrow("title");
  });

  test("real git writes and reads the trailers", () => {
    const directory = repo();
    git(directory, ["checkout", "-q", "-b", planBranch(PLAN)]);
    expect(git(directory, ["branch", "--show-current"]).trim()).toBe(planBranch(PLAN));

    commit(directory, "base", "base.txt", "base");
    const sha = commit(directory, commitMessage(input), "a.txt", "one");
    const message = git(directory, ["log", "-1", "--format=%B", sha]);
    expect(validateCommit(message, PLAN)).toEqual([]);
    const parsed = git(directory, ["log", "-1", "--format=%(trailers:key=Conductor-Plan,valueonly)", sha]).trim();
    expect(parsed).toBe(PLAN);

    const fixupSha = commit(directory, fixupMessage(commitMessage(input)), "b.txt", "two");
    expect(git(directory, ["log", "-1", "--format=%s", fixupSha]).trim()).toBe(
      `fixup! conductor(step ${STEP}): verify plan step`,
    );
    const before = git(directory, ["rev-list", "--count", "HEAD"]).trim();
    expect(before).toBe("3");

    git(directory, ["rebase", "--autosquash", "--interactive", "HEAD~2"], { GIT_SEQUENCE_EDITOR: "true" });
    expect(git(directory, ["rev-list", "--count", "HEAD"]).trim()).toBe("2");
    expect(validateCommit(git(directory, ["log", "-1", "--format=%B"]), PLAN)).toEqual([]);
  }, 30_000);

  test("a gate file needs an explicit declaration naming it", () => {
    const message = commitMessage(input);
    expect(validateGateChanges(message, ["src/agent/prompt.ts"])).toEqual([]);
    expect(validateGateChanges(message, ["conductor.json"])).toContain(
      "gate file conductor.json changed without naming it in Conductor-Gate-Work",
    );
    const declared = `${message}\nConductor-Gate-Work: enable the policy in conductor.json for this plan\nConductor-Approval: 01MAPPROVAL`;
    expect(validateGateChanges(declared, ["conductor.json", "src/agent/prompt.ts"])).toEqual([]);
    const wrongPath = `${message}\nConductor-Gate-Work: review src/shared/db.ts\nConductor-Approval: 01MAPPROVAL`;
    expect(validateGateChanges(wrongPath, ["conductor.json"])).toHaveLength(1);
    const noApproval = `${message}\nConductor-Gate-Work: enable the policy in conductor.json`;
    expect(validateGateChanges(noApproval, ["conductor.json"])).toContain(
      "gate files conductor.json changed without a Conductor-Approval id",
    );
  });
});
