import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { reconcileTruth } from "#src/capabilities/truth/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function repo(): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "conductor-repair-"));
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  return { root, base: git(root, ["rev-parse", "HEAD"]) };
}

interface SeedOptions {
  readonly status?: string;
  readonly branch?: string | null;
  readonly baseCommit?: string | null;
  readonly attemptCount?: number;
  readonly maxAttempts?: number;
  readonly withRun?: boolean;
}

interface Seed {
  readonly db: Database;
  readonly stepId: string;
  readonly runId: string;
}

function seed(root: string, options: SeedOptions = {}): Seed {
  const db = openDatabase(":memory:");
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws','ws',?,?,?)").run(
    root,
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se','ws','opencode','rt',?,?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, branch, base_commit, created_at, updated_at)
     VALUES ('pl','se',1,'plan','goal',?,?,?,?,?)`,
  ).run(
    options.status ?? "active",
    options.branch === undefined ? "main" : options.branch,
    options.baseCommit ?? "",
    NOW,
    NOW,
  );
  const stepId = "st-one";
  const runId = "rn-one";
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, attempt_count, max_attempts, created_at, updated_at)
     VALUES (?, 'pl', 1, 'one', 'one', 'd', '[]', '[]', 'unverified', ?, ?, ?, ?)`,
  ).run(stepId, options.attemptCount ?? 1, options.maxAttempts ?? 3, NOW, NOW);
  if (options.withRun !== false) {
    db.query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, result_commit, result_tree, changed_paths_json, no_code_change, created_at, updated_at)
       VALUES (?, ?, 'se', 1, 'succeeded', NULL, NULL, NULL, 0, ?, ?)`,
    ).run(runId, stepId, NOW, NOW);
  }
  return { db, stepId, runId };
}

function commitWithTrailer(
  root: string,
  stepId: string,
  file = "work.ts",
): { commitRef: string; parentRef: string; treeHash: string } {
  writeFileSync(join(root, file), `export const work = 1;\n`);
  git(root, ["add", file]);
  git(root, ["commit", "-q", "-m", `work\n\nConductor-Step: ${stepId}`]);
  return {
    commitRef: git(root, ["rev-parse", "HEAD"]),
    parentRef: git(root, ["rev-parse", "HEAD^"]),
    treeHash: git(root, ["rev-parse", "HEAD^{tree}"]),
  };
}

function stepStatus(
  db: Database,
  stepId: string,
): { status: string; stale_reason: string | null; attempt_count: number } {
  return mustExist(
    checkedRow(
      z.object({ status: z.string(), stale_reason: z.string().nullable(), attempt_count: z.number() }),
      db.query("SELECT status, stale_reason, attempt_count FROM steps WHERE id = ?").get(stepId),
    ),
    "step",
  );
}

describe("the truth repair", () => {
  test("a trailer commit on the plan branch rebinds the latest succeeded run", async () => {
    const target = repo();
    const setup = seed(target.root, { baseCommit: target.base });
    const saved = commitWithTrailer(target.root, setup.stepId);

    const report = await reconcileTruth(setup.db, { now: NOW });
    expect(report.reboundSteps).toBe(1);
    expect(report.requeuedSteps).toBe(0);
    expect(stepStatus(setup.db, setup.stepId).status).toBe("done");
    const run = mustExist(
      checkedRow(
        z.object({
          base_commit: z.string().nullable(),
          result_commit: z.string().nullable(),
          result_tree: z.string().nullable(),
          changed_paths_json: z.string().nullable(),
          no_code_change: z.number(),
        }),
        setup.db
          .query(
            "SELECT base_commit, result_commit, result_tree, changed_paths_json, no_code_change FROM runs WHERE id = ?",
          )
          .get(setup.runId),
      ),
      "run",
    );
    expect(run.base_commit).toBe(saved.parentRef);
    expect(run.result_commit).toBe(saved.commitRef);
    expect(run.result_tree).toBe(saved.treeHash);
    expect(JSON.parse(run.changed_paths_json ?? "[]")).toEqual(["work.ts"]);
    expect(run.no_code_change).toBe(0);
    const event = mustExist(
      checkedRow(
        z.object({ event: z.string(), commit_sha: z.string().nullable(), payload_json: z.string() }),
        setup.db
          .query(
            "SELECT event, commit_sha, payload_json FROM truth_events WHERE step_id = ? ORDER BY created_at DESC LIMIT 1",
          )
          .get(setup.stepId),
      ),
      "event",
    );
    expect(event.event).toBe("step.rebound");
    expect(event.commit_sha).toBe(saved.commitRef);
    expect(JSON.parse(event.payload_json)).toMatchObject({ previous: "unverified", source: "trailer" });
  });

  test("a trailer commit that is not an ancestor of the plan branch requeues", async () => {
    const target = repo();
    const setup = seed(target.root, { status: "blocked", baseCommit: target.base });
    git(target.root, ["checkout", "-q", "-b", "side"]);
    commitWithTrailer(target.root, setup.stepId, "side.ts");
    git(target.root, ["checkout", "-q", "main"]);

    const report = await reconcileTruth(setup.db, { now: NOW });
    expect(report.reboundSteps).toBe(0);
    expect(report.requeuedSteps).toBe(1);
    expect(["pending", "ready"]).toContain(stepStatus(setup.db, setup.stepId).status);
    const plan = mustExist(
      checkedRow(z.object({ status: z.string() }), setup.db.query("SELECT status FROM plans WHERE id = 'pl'").get()),
      "plan",
    );
    expect(plan.status).toBe("active");
  });

  test("an exhausted unverified step gets one attempt back", async () => {
    const target = repo();
    const setup = seed(target.root, { baseCommit: target.base, attemptCount: 3, maxAttempts: 3 });

    const report = await reconcileTruth(setup.db, { now: NOW });
    expect(report.requeuedSteps).toBe(1);
    const step = stepStatus(setup.db, setup.stepId);
    expect(["pending", "ready"]).toContain(step.status);
    expect(step.attempt_count).toBe(2);
    const event = mustExist(
      checkedRow(
        z.object({ payload_json: z.string() }),
        setup.db
          .query("SELECT payload_json FROM truth_events WHERE step_id = ? ORDER BY created_at DESC LIMIT 1")
          .get(setup.stepId),
      ),
      "event",
    );
    expect(JSON.parse(event.payload_json)).toMatchObject({ restoredAttempt: true, reason: "no_trailer_commit" });
  });

  test("two truth ticks leave no unverified step behind", async () => {
    const target = repo();
    const setup = seed(target.root, { baseCommit: target.base });
    commitWithTrailer(target.root, setup.stepId);
    await reconcileTruth(setup.db, { now: NOW });
    const report = await reconcileTruth(setup.db, { now: NOW + 1 });
    expect(report.reboundSteps).toBe(0);
    expect(report.requeuedSteps).toBe(0);
    const count = checkedRow(
      countRowSchema,
      setup.db.query("SELECT COUNT(*) AS n FROM steps WHERE status = 'unverified'").get(),
    )?.n;
    expect(count).toBe(0);
  });

  test("a workspace outside git blocks with no_repository instead of inventing proof", async () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-no-repo-"));
    const setup = seed(root, { baseCommit: "base-sha", branch: null });

    const report = await reconcileTruth(setup.db, { now: NOW });
    expect(report.noRepositorySteps).toBe(1);
    expect(report.reboundSteps).toBe(0);
    expect(stepStatus(setup.db, setup.stepId)).toMatchObject({
      status: "blocked",
      stale_reason: "no_repository",
    });
  });
});
