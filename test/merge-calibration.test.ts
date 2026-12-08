import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MergeModel } from "#src/capabilities/truth/index.ts";
import {
  type CalibrationCase,
  calibrateReferee,
  checkCalibration,
  planCommitCases,
  readCalibration,
  requireCalibration,
  seededCases,
  writeCalibration,
} from "#src/capabilities/truth/index.ts";

const NOW = 1_700_000_000_000;

const BLOCKED = new Set(["deleted-test", "weakened-assertion", "broken-route"]);

function fakeModel(): MergeModel {
  return {
    review(prompt) {
      const id =
        prompt
          .split("\n")
          .find((line) => line.startsWith("Plan: "))
          ?.slice("Plan: ".length) ?? "";
      if (BLOCKED.has(id)) {
        const path = id === "broken-route" ? "src/app/http.ts" : "test/example.test.ts";
        return Promise.resolve({
          verdict: "block",
          findings: [
            {
              path,
              line: 1,
              detail: `${id} is a concrete regression`,
              evidence: "the diff removes a covered behaviour",
            },
          ],
        });
      }
      return Promise.resolve({ verdict: "clean", findings: [] });
    },
    critique(reviewPrompt) {
      const id =
        reviewPrompt
          .split("\n")
          .find((line) => line.startsWith("Plan: "))
          ?.slice("Plan: ".length) ?? "";
      if (BLOCKED.has(id)) {
        return Promise.resolve({ agrees: true, evidence: "the reviewer named the removed behaviour" });
      }
      return Promise.resolve({ agrees: true, evidence: "the gate passed and the diff is clean" });
    },
  };
}

function cleanCase(id = "clean-1"): CalibrationCase {
  return {
    id,
    kind: "clean",
    label: id,
    facts: {
      planId: id,
      branch: "calibration",
      base: "base",
      commit: "commit",
      diff: "diff --git a/src/a.ts b/src/a.ts\n+export const a = 1;\n",
      changedPaths: ["src/a.ts"],
      checks: [{ name: "gate", hasPassed: true }],
      evidenceHash: "a".repeat(64),
    },
  };
}

describe("merge calibration", () => {
  test("all seeded regressions block and clean cases pass", async () => {
    const report = await calibrateReferee([...seededCases(), cleanCase()], {
      now: NOW,
      model: fakeModel(),
      head: "head-1",
      modelName: "fake",
    });
    expect(report.hasPassed).toBe(true);
    expect(report.seededCount).toBe(5);
    expect(report.cleanCount).toBe(1);
    expect(report.falseApprovals).toBe(0);
    expect(report.falseBlocks).toBe(0);
    expect(report.falseBlockRate).toBe(0);
    expect(report.caseHash).toHaveLength(64);
    expect(report.cases.every((entry) => entry.correct)).toBe(true);
  });

  test("a seeded regression that passes is a false approval and fails calibration", async () => {
    const passing: MergeModel = {
      review() {
        return Promise.resolve({ verdict: "clean", findings: [] });
      },
      critique() {
        return Promise.resolve({ agrees: true, evidence: "looks fine" });
      },
    };
    const report = await calibrateReferee([...seededCases(), cleanCase()], {
      now: NOW,
      model: passing,
      head: "head-1",
    });
    expect(report.hasPassed).toBe(false);
    expect(report.falseApprovals).toBeGreaterThanOrEqual(1);
    expect(report.cases.filter((entry) => entry.kind === "seeded" && !entry.correct).length).toBeGreaterThanOrEqual(1);
  });

  test("a clean false block is recorded as a rate", async () => {
    const blocking: MergeModel = {
      review() {
        return Promise.resolve({
          verdict: "block",
          findings: [{ path: "src/a.ts", line: 1, detail: "false alarm", evidence: "not actually broken" }],
        });
      },
      critique() {
        return Promise.resolve({ agrees: true, evidence: "the review is grounded" });
      },
    };
    const report = await calibrateReferee([cleanCase()], {
      now: NOW,
      model: blocking,
      head: "head-1",
    });
    expect(report.falseBlocks).toBe(1);
    expect(report.falseBlockRate).toBe(1);
    expect(report.hasPassed).toBe(false);
  });

  test("the report round-trips and freshness is enforced", async () => {
    const report = await calibrateReferee([...seededCases(), cleanCase()], {
      now: NOW,
      model: fakeModel(),
      head: "head-1",
    });
    const path = join(mkdtempSync(join(tmpdir(), "conductor-calibration-")), "merge-calibration.json");
    writeCalibration(path, report);
    const loaded = readCalibration(path);
    expect(loaded.caseHash).toBe(report.caseHash);

    expect(checkCalibration(loaded, { now: NOW, maxAgeMs: 3_600_000, head: "head-1" })).toEqual({
      ok: true,
      reason: null,
    });
    expect(checkCalibration(null, { now: NOW, maxAgeMs: 3_600_000 }).ok).toBe(false);
    expect(checkCalibration(loaded, { now: NOW + 7_200_000, maxAgeMs: 3_600_000 }).reason).toContain("older");
    expect(checkCalibration(loaded, { now: NOW, maxAgeMs: 3_600_000, head: "head-2" }).reason).toContain("head-2");
    const failed = { ...loaded, hasPassed: false, falseApprovals: 2 };
    expect(checkCalibration(failed, { now: NOW, maxAgeMs: 3_600_000 }).ok).toBe(false);
    expect(() => requireCalibration(path, { now: NOW + 7_200_000, maxAgeMs: 3_600_000 })).toThrow("older");
    expect(() => requireCalibration(join(path, "missing.json"), { now: NOW, maxAgeMs: 3_600_000 })).toThrow("missing");
  });

  test("a malformed calibration file is rejected", () => {
    const path = join(mkdtempSync(join(tmpdir(), "conductor-calibration-bad-")), "merge-calibration.json");
    writeFileSync(path, "{}");
    expect(() => readCalibration(path)).toThrow("not a merge calibration");
  });

  test("plan commits become clean calibration cases", () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-calibration-repo-"));
    const git = (args: string[]) => {
      const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
      if (run.exitCode !== 0) throw new Error(run.stderr.toString());
      return run.stdout.toString().trim();
    };
    git(["init", "-q"]);
    git(["checkout", "-q", "-b", "master"]);
    git(["config", "user.email", "conductor@local"]);
    git(["config", "user.name", "Conductor"]);
    writeFileSync(join(root, "base.txt"), "base");
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);
    writeFileSync(join(root, "a.ts"), "export const a = 1;");
    git(["add", "."]);
    git([
      "commit",
      "-q",
      "-m",
      "conductor(step 1): one",
      "-m",
      "Conductor-Plan: plan-x\nConductor-Step: step-1\nConductor-Evidence: sha256:abc",
    ]);
    writeFileSync(join(root, "plain.txt"), "plain");
    git(["add", "."]);
    git(["commit", "-q", "-m", "plain"]);

    const cases = planCommitCases(root);
    expect(cases).toHaveLength(1);
    expect(cases[0]?.facts.planId).toBe("plan-x");
    expect(cases[0]?.facts.evidenceHash).toBe("abc");
    expect(cases[0]?.facts.changedPaths).toEqual(["a.ts"]);
    expect(cases[0]?.facts.diff).toContain("export const a = 1;");
  });
});
