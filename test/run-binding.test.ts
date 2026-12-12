import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ensurePlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import { assertStepBound, recordRunBinding } from "#src/capabilities/runs/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { type Database, openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

interface Fixture {
  readonly db: Database;
  readonly root: string;
  readonly runId: string;
  readonly stepId: string;
  readonly base: string;
}

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

function repo(): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "conductor-binding-"));
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  writeFileSync(join(root, ".gitignore"), ".conductor/\n");
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  return { root, base: git(root, ["rev-parse", "HEAD"]) };
}

function fixture(root?: string): Fixture {
  const db = openDatabase(":memory:");
  const setup = root ? { root, base: existsSync(join(root, ".git")) ? git(root, ["rev-parse", "HEAD"]) : "" } : repo();
  const stepId = "step-1";
  const runId = "run-1";
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'ws', ?, ?, ?)").run(
    setup.root,
    NOW,
    NOW,
  );
  db.query(
    `INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at)
     VALUES ('session', 'ws', 'generic-http', 'runtime', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at)
     VALUES ('plan', 'session', 1, 'plan', 'goal', 'active', ?, ?)`,
  ).run(NOW, NOW);
  ensurePlanFinish(db, "plan", NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, status, created_at, updated_at)
     VALUES (?, 'plan', 1, 's1', 'step', 'description', 'verifying', ?, ?)`,
  ).run(stepId, NOW, NOW);
  db.query(
    `INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at)
     VALUES (?, ?, 'session', 1, 'succeeded', ?, ?)`,
  ).run(runId, stepId, NOW, NOW);
  return { db, root: setup.root, runId, stepId, base: setup.base };
}

const runBindingSchema = z.object({
  base_commit: z.string().nullable(),
  result_commit: z.string().nullable(),
  result_tree: z.string().nullable(),
  changed_paths_json: z.string().nullable(),
  untracked_paths_json: z.string().nullable(),
  evidence_hash: z.string().nullable(),
  evidence_path: z.string().nullable(),
  worktree_path: z.string().nullable(),
  no_code_change: z.number(),
});

type RunBinding = z.infer<typeof runBindingSchema>;

function readRun(db: Database, runId: string): RunBinding {
  return mustExist(
    checkedRow(
      runBindingSchema,
      db
        .query(
          `SELECT base_commit, result_commit, result_tree, changed_paths_json, untracked_paths_json, evidence_hash, evidence_path, worktree_path, no_code_change
           FROM runs WHERE id = ?`,
        )
        .get(runId),
    ),
    "run",
  );
}

describe("run binding", () => {
  test("records the commit, tree and changed paths", () => {
    const f = fixture();
    f.db.query("UPDATE runs SET base_commit = ? WHERE id = ?").run(f.base, f.runId);
    writeFileSync(join(f.root, "a.ts"), "export const a = 1;\n");
    git(f.root, ["add", "."]);
    git(f.root, ["commit", "-q", "-m", "change"]);
    const head = git(f.root, ["rev-parse", "HEAD"]);
    const tree = git(f.root, ["rev-parse", "HEAD^{tree}"]);

    const result = recordRunBinding(f.db, { runId: f.runId, root: f.root, now: NOW, evidence: null });
    expect(result.bound).toBe(true);
    expect(result.noCodeChange).toBe(false);

    const run = readRun(f.db, f.runId);
    expect(run.base_commit).toBe(f.base);
    expect(run.result_commit).toBe(head);
    expect(run.result_tree).toBe(tree);
    expect(JSON.parse(run.changed_paths_json ?? "[]")).toEqual(["a.ts"]);
    expect(run.worktree_path).toBe(f.root);
    expect(run.no_code_change).toBe(0);
    expect(assertStepBound(f.db, f.stepId).bound).toBe(true);
  });

  test("a run with no changes is an explicit no-code-change", () => {
    const f = fixture();
    f.db.query("UPDATE runs SET base_commit = ? WHERE id = ?").run(f.base, f.runId);
    const result = recordRunBinding(f.db, { runId: f.runId, root: f.root, now: NOW, evidence: null });
    expect(result.bound).toBe(true);
    expect(result.noCodeChange).toBe(true);
    const run = readRun(f.db, f.runId);
    expect(run.no_code_change).toBe(1);
    expect(JSON.parse(run.changed_paths_json ?? "[]")).toEqual([]);
    expect(assertStepBound(f.db, f.stepId).bound).toBe(true);
  });

  test("a run with no recorded base is unbound and asks for a commit", () => {
    const f = fixture();
    const result = recordRunBinding(f.db, { runId: f.runId, root: f.root, now: NOW, evidence: null });
    expect(result.bound).toBe(false);
    expect(result.noCodeChange).toBe(false);
    expect(result.reason).toContain("no recorded base");
    expect(result.reason).not.toContain("gate change refused");
    expect(assertStepBound(f.db, f.stepId).bound).toBe(false);
  });

  test("a tracked dirty file fails the binding and names the path", () => {
    const f = fixture();
    f.db.query("UPDATE runs SET base_commit = ? WHERE id = ?").run(f.base, f.runId);
    writeFileSync(join(f.root, "base.txt"), "dirty\n");
    const result = recordRunBinding(f.db, { runId: f.runId, root: f.root, now: NOW, evidence: null });
    expect(result.bound).toBe(false);
    expect(result.reason).toContain("uncommitted tracked changes");
    expect(result.reason).toContain("base.txt");
    expect(readRun(f.db, f.runId).no_code_change).toBe(0);
  });

  test("an unrelated untracked file does not block a correct commit", () => {
    const f = fixture();
    f.db.query("UPDATE runs SET base_commit = ? WHERE id = ?").run(f.base, f.runId);
    writeFileSync(join(f.root, "a.ts"), "export const a = 1;\n");
    git(f.root, ["add", "."]);
    git(f.root, ["commit", "-q", "-m", "change"]);
    writeFileSync(join(f.root, "untracked.json"), "{}\n");
    const result = recordRunBinding(f.db, { runId: f.runId, root: f.root, now: NOW, evidence: null });
    expect(result.bound).toBe(true);
    expect(result.reason).toBeNull();
    expect(JSON.parse(readRun(f.db, f.runId).untracked_paths_json ?? "[]")).toEqual(["untracked.json"]);
  });

  test("a non-git workspace records an explicit no-code-change", () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-binding-nogit-"));
    const f = fixture(root);
    const result = recordRunBinding(f.db, { runId: f.runId, root, now: NOW, evidence: null });
    expect(result.bound).toBe(true);
    expect(result.noCodeChange).toBe(true);
    expect(readRun(f.db, f.runId).no_code_change).toBe(1);
  });

  test("a manifest planted in the project is never bound as evidence", () => {
    const f = fixture();
    f.db.query("UPDATE runs SET base_commit = ? WHERE id = ?").run(f.base, f.runId);
    const dir = join(f.root, ".conductor", "evidence", f.stepId, f.runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), `${JSON.stringify({ version: 1, commands: [], artifacts: [] })}\n`);

    recordRunBinding(f.db, { runId: f.runId, root: f.root, now: NOW, evidence: null });
    const run = readRun(f.db, f.runId);
    expect(run.evidence_hash).toBeNull();
    expect(run.evidence_path).toBeNull();
  });

  test("binding records the evidence Conductor produced", () => {
    const f = fixture();
    f.db.query("UPDATE runs SET base_commit = ? WHERE id = ?").run(f.base, f.runId);
    recordRunBinding(f.db, {
      runId: f.runId,
      root: f.root,
      now: NOW,
      evidence: { hash: "conductor-hash", path: "/state/manifest.json" },
    });
    const run = readRun(f.db, f.runId);
    expect(run.evidence_hash).toBe("conductor-hash");
    expect(run.evidence_path).toBe("/state/manifest.json");
  });

  test("a run with no binding is refused", () => {
    const f = fixture();
    const result = assertStepBound(f.db, f.stepId);
    expect(result.bound).toBe(false);
    expect(result.reason).toContain("no commit binding");
  });

  test("a manual completion needs a reason and a commit or no_commit", async () => {
    const f = fixture();
    const { repair } = await import("#src/capabilities/repairs/index.ts");
    const host = { db: f.db, now: NOW };
    expect(() =>
      repair(host, { entity: "step", entityId: f.stepId, action: "complete", actor: "test", reason: "manual" }),
    ).toThrow(/commit/);
    expect(() =>
      repair(host, {
        entity: "step",
        entityId: f.stepId,
        action: "complete",
        actor: "test",
        reason: "",
        evidence: { no_commit: true },
      }),
    ).toThrow(/reason/);
    const outcome = repair(host, {
      entity: "step",
      entityId: f.stepId,
      action: "complete",
      actor: "test",
      reason: "manual",
      evidence: { no_commit: true },
    });
    expect(outcome.status).toBe("repaired");
    expect(
      mustExist(
        checkedRow(z.object({ status: z.string() }), f.db.query("SELECT status FROM steps WHERE id = ?").get(f.stepId)),
        "step",
      ).status,
    ).toBe("done");
  });
});
