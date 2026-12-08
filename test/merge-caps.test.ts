import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "#src/app/cli/run.ts";
import {
  evaluateMergeCaps,
  landPlan,
  measureMergeCaps,
  MERGE_CAPS_POLICY,
} from "#src/capabilities/truth/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, isRecord } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonRecord, makeCtx } from "#test/helpers.ts";

const NOW = 1_700_000_000_000;
const BRANCH = "conductor/plan";

function git(root: string, args: readonly string[], env: Record<string, string> = {}): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

function commitAt(root: string, name: string, lineCount: number, atMs: number): void {
  writeFileSync(join(root, `${name}.txt`), "x\n".repeat(lineCount));
  git(root, ["add", "."]);
  const date = new Date(atMs).toISOString();
  git(root, ["commit", "-q", "-m", name], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
}

/** A master plus a branch two commits ahead, with controlled commit dates. */
function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-caps-"));
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "."]);
  const date = new Date(NOW).toISOString();
  git(root, ["commit", "-q", "-m", "base"], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  git(root, ["checkout", "-q", "-b", BRANCH]);
  return root;
}

function readingOf(report: ReturnType<typeof evaluateMergeCaps>, name: string) {
  return report.readings.find((entry) => entry.name === name);
}

function recordsOf(input: unknown): Record<string, unknown>[] {
  if (!Array.isArray(input)) return [];
  return input.filter((item): item is Record<string, unknown> => isRecord(item));
}

describe("merge caps evaluator", () => {
  test("under, at target and over hard with a fake clock", () => {
    const under = evaluateMergeCaps({
      now: NOW,
      oldestCommitAt: NOW - 60 * 60_000,
      aheadCount: 3,
      sliceLineCount: 100,
      gateDurationMs: 5 * 60_000,
    });
    expect(under.level).toBe("ok");
    expect(under.readings).toHaveLength(4);

    const atTarget = evaluateMergeCaps({
      now: NOW,
      oldestCommitAt: NOW - MERGE_CAPS_POLICY.ageTargetMs,
      aheadCount: MERGE_CAPS_POLICY.commitTarget,
      sliceLineCount: MERGE_CAPS_POLICY.sliceTargetLines,
      gateDurationMs: MERGE_CAPS_POLICY.gateHardMs,
    });
    expect(atTarget.level).toBe("ok");

    const target = evaluateMergeCaps({
      now: NOW,
      oldestCommitAt: NOW - MERGE_CAPS_POLICY.ageTargetMs - 1,
      aheadCount: MERGE_CAPS_POLICY.commitTarget + 1,
      sliceLineCount: MERGE_CAPS_POLICY.sliceTargetLines + 1,
      gateDurationMs: null,
    });
    expect(target.level).toBe("target");
    expect(readingOf(target, "age")?.level).toBe("target");
    expect(readingOf(target, "commits")?.level).toBe("target");
    expect(readingOf(target, "slice")?.level).toBe("target");
    expect(readingOf(target, "gate")?.level).toBe("ok");

    const hard = evaluateMergeCaps({
      now: NOW,
      oldestCommitAt: NOW - MERGE_CAPS_POLICY.ageHardMs - 1,
      aheadCount: MERGE_CAPS_POLICY.commitHard + 1,
      sliceLineCount: MERGE_CAPS_POLICY.sliceHardLines + 1,
      gateDurationMs: MERGE_CAPS_POLICY.gateHardMs + 1,
    });
    expect(hard.level).toBe("hard");
    expect(readingOf(hard, "age")?.level).toBe("hard");
    expect(readingOf(hard, "commits")?.measuredCount).toBe(21);
    expect(readingOf(hard, "slice")?.measuredCount).toBe(801);
    expect(readingOf(hard, "gate")?.level).toBe("hard");
  });
});

describe("merge caps measurement", () => {
  test("measures the oldest unmerged commit, the count and the slice", () => {
    const root = repo();
    commitAt(root, "a", 10, NOW - 30 * 60_000);
    commitAt(root, "b", 5, NOW - 10 * 60_000);

    const measurement = measureMergeCaps({ root, branchName: BRANCH, now: NOW });
    expect(readingOf(measurement.report, "age")?.measuredMs).toBe(30 * 60_000);
    expect(readingOf(measurement.report, "commits")?.measuredCount).toBe(2);
    expect(readingOf(measurement.report, "slice")?.measuredCount).toBe(15);
    expect(measurement.report.level).toBe("ok");
  });

  test("a stale branch and a 21-commit branch are hard", () => {
    const stale = repo();
    commitAt(stale, "old", 1, NOW - MERGE_CAPS_POLICY.ageHardMs - 60_000);
    expect(measureMergeCaps({ root: stale, branchName: BRANCH, now: NOW }).report.level).toBe("hard");

    const crowded = repo();
    for (let index = 0; index < 21; index += 1) {
      commitAt(crowded, `c${index}`, 1, NOW - (21 - index) * 60_000);
    }
    const report = measureMergeCaps({ root: crowded, branchName: BRANCH, now: NOW }).report;
    expect(readingOf(report, "commits")?.measuredCount).toBe(21);
    expect(readingOf(report, "commits")?.level).toBe("hard");
  });

  test("801 changed lines are hard", () => {
    const root = repo();
    commitAt(root, "big", MERGE_CAPS_POLICY.sliceHardLines + 1, NOW - 60_000);
    const report = measureMergeCaps({ root, branchName: BRANCH, now: NOW }).report;
    expect(readingOf(report, "slice")?.measuredCount).toBe(801);
    expect(readingOf(report, "slice")?.level).toBe("hard");
  });

  test("a rebase onto master resets the slice", () => {
    const root = repo();
    commitAt(root, "a", 100, NOW - 60 * 60_000);
    git(root, ["checkout", "-q", "master"]);
    git(root, ["merge", "-q", "--ff-only", BRANCH]);
    commitAt(root, "master", 5, NOW - 30 * 60_000);
    git(root, ["checkout", "-q", BRANCH]);
    git(root, ["rebase", "-q", "master"]);

    const report = measureMergeCaps({ root, branchName: BRANCH, now: NOW }).report;
    expect(readingOf(report, "slice")?.measuredCount).toBe(0);
  });
});

function landFixture(): { root: string; bare: string; db: Database } {
  const root = mkdtempSync(join(tmpdir(), "conductor-caps-land-"));
  const bare = mkdtempSync(join(tmpdir(), "conductor-caps-remote-"));
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "."]);
  const date = new Date(NOW).toISOString();
  git(root, ["commit", "-q", "-m", "base"], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  git(bare, ["init", "--bare", "-q"]);
  git(root, ["remote", "add", "origin", bare]);
  git(root, ["push", "-q", "-u", "origin", "master"]);
  git(root, ["checkout", "-q", "-b", "conductor/pl-caps"]);
  commitAt(root, "old", 1, NOW - MERGE_CAPS_POLICY.ageHardMs - 60_000);

  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws', 'ws', ?, '{}', ?, ?)",
  ).run(root, NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se', 'ws', 'opencode', 'rt', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, branch, created_at, updated_at)
     VALUES ('pl-caps', 'se', 1, 'caps', 'goal', 'done', 'conductor/pl-caps', ?, ?)`,
  ).run(NOW, NOW);
  for (const key of ["one", "two"]) {
    db.query(
      `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
       VALUES (?, 'pl-caps', 1, ?, ?, 'd', '[]', '[]', 'done', ?, ?)`,
    ).run(`st-${key}`, key, key, NOW, NOW);
  }
  return { root, bare, db };
}

describe("landing refuses a hard cap", () => {
  test("landPlan refuses a stale branch and leaves the remote untouched", async () => {
    const fixture = landFixture();
    const before = git(fixture.bare, ["rev-parse", "master"]);
    const outcome = await landPlan({
      root: fixture.root,
      planId: "pl-caps",
      branch: "conductor/pl-caps",
      target: "master",
      remote: "origin",
      gateCommand: "true",
      now: NOW,
      db: fixture.db,
    });
    expect(outcome.landed).toBe(false);
    expect(outcome.landed ? "" : outcome.kind).toBe("merge_caps");
    expect(git(fixture.bare, ["rev-parse", "master"])).toBe(before);
  });

  test("land-verify --caps-only refuses a hard cap and accepts a fresh branch", () => {
    const root = repo();
    const script = resolve(import.meta.dir, "..", "scripts", "land-verify.ts");
    const run = () =>
      Bun.spawnSync(["bun", "run", script, "--caps-only"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, CONDUCTOR_ROOT: root, BRANCH, BASE: "master" },
      });

    const passing = run();
    expect(passing.exitCode).toBe(0);

    commitAt(root, "old", 1, NOW - MERGE_CAPS_POLICY.ageHardMs - 60_000);
    const failing = run();
    expect(failing.exitCode).toBe(1);
    expect(failing.stdout.toString()).toContain("merge caps");
  });
});

describe("caps are visible", () => {
  test("status and plan show carry the four readings", async () => {
    const root = repo();
    const context = makeCtx({
      root,
      attach: true,
      clock: new FixedClock(Date.now()),
      config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true } },
    });
    const plan = context.conductor.createPlan({
      sessionId: context.sessionId,
      title: "caps",
      goal: "show caps",
      steps: [
        {
          key: "one",
          title: "one",
          description: "write a file",
          acceptance: [{ kind: "file", path: "a.txt", contains: "one" }],
        },
      ],
    });
    context.conductor.submitPlan(plan.id);

    const status = context.conductor.status();
    const branches = recordsOf(status["active_plan_branches"]);
    const entry = branches.find((item) => item["branch"] === `conductor/${plan.id}`);
    expect(entry).toBeDefined();
    const caps = entry ? entry["merge_caps"] : null;
    expect(isRecord(caps)).toBe(true);
    const readings = isRecord(caps) ? caps["readings"] : null;
    expect(Array.isArray(readings) ? readings.length : 0).toBe(4);

    const output: string[] = [];
    await runCli(["plan", "show", plan.id], {
      conductor: context.conductor,
      db: context.db,
      out: (text) => output.push(text),
    });
    const printed = jsonRecord(output.join("\n"));
    const shownCaps = printed["merge_caps"];
    expect(isRecord(shownCaps)).toBe(true);
    expect(isRecord(shownCaps) && Array.isArray(shownCaps["readings"]) ? shownCaps["readings"].length : 0).toBe(4);
  });
});
