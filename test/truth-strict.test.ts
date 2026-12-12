import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ensurePlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import { getStep } from "#src/capabilities/plans/index.ts";
import { reconcileTruth } from "#src/capabilities/truth/index.ts";
import { evaluatePlan } from "#src/engine/domain/plans.ts";
import { MIGRATIONS, migrate, openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { writeFiles } from "#test/enforcement-fixtures.ts";

const NOW = 1_700_000_000_000;

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function repo(files: Record<string, string> = {}): { root: string; commit: string; tree: string } {
  const root = mkdtempSync(join(tmpdir(), "conductor-strict-"));
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  writeFiles(root, files);
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "a"]);
  return {
    root,
    commit: git(root, ["rev-parse", "HEAD"]),
    tree: git(root, ["rev-parse", "HEAD^{tree}"]),
  };
}

interface SeedStep {
  readonly key: string;
  readonly dependsOn?: string;
  readonly status?: string;
}

interface Seed {
  readonly db: Database;
  readonly root: string;
  readonly ids: Map<string, string>;
}

function seed(steps: readonly SeedStep[], root: string, db = openDatabase(":memory:")): Seed {
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'ws', ?, ?, ?)").run(
    root,
    NOW,
    NOW,
  );
  db.query(
    `INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at)
     VALUES ('se', 'ws', 'generic-http', 'rt', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at)
     VALUES ('pl', 'se', 1, 'plan', 'goal', 'active', ?, ?)`,
  ).run(NOW, NOW);
  if (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plan_finish'").get()) {
    ensurePlanFinish(db, "pl", NOW);
  }
  const ids = new Map<string, string>();
  for (const step of steps) {
    const id = `st-${step.key}`;
    ids.set(step.key, id);
    db.query(
      `INSERT INTO steps (id, plan_id, plan_version, key, title, description, status, depends_on_json, created_at, updated_at)
       VALUES (?, 'pl', 1, ?, ?, 'd', ?, ?, ?, ?)`,
    ).run(
      id,
      step.key,
      step.key,
      step.status ?? "done",
      JSON.stringify(step.dependsOn ? [step.dependsOn] : []),
      NOW,
      NOW,
    );
  }
  return { db, root, ids };
}

function bind(
  setup: Seed,
  key: string,
  fields: {
    commit?: string | null;
    tree?: string | null;
    paths?: string | null;
    noCodeChange?: number;
    existingRun?: boolean;
  },
): void {
  if (fields.existingRun === false) return;
  const stepId = setup.ids.get(key);
  if (!stepId) throw new Error(`no step ${key}`);
  setup.db
    .query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, result_commit, result_tree, changed_paths_json, no_code_change, created_at, updated_at)
       VALUES (?, ?, 'se', 1, 'succeeded', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `rn-${key}`,
      stepId,
      fields.commit ?? null,
      fields.tree ?? null,
      fields.paths ?? null,
      fields.noCodeChange ?? 0,
      NOW,
      NOW,
    );
}

function statusOf(setup: Seed, key: string): { status: string; stale_reason: string | null } {
  const id = setup.ids.get(key);
  if (!id) throw new Error(`no step ${key}`);
  return (
    checkedRow(
      z.object({ status: z.string(), stale_reason: z.string().nullable() }),
      setup.db.query("SELECT status, stale_reason FROM steps WHERE id = ?").get(id),
    ) ?? { status: "missing", stale_reason: null }
  );
}

describe("strict truth", () => {
  test("an unbound step without a trailer is requeued, not left unverified", async () => {
    const code = repo();
    const setup = seed([{ key: "first" }, { key: "second", dependsOn: "first", status: "pending" }], code.root);
    setup.db.query("UPDATE plans SET base_commit = ?, branch = 'main' WHERE id = 'pl'").run(code.commit);
    bind(setup, "first", { existingRun: false });

    const report = await reconcileTruth(setup.db, { now: NOW });
    expect(report.unboundSteps).toBe(1);
    expect(report.unverifiedSteps).toBe(1);
    expect(report.requeuedSteps).toBe(1);
    expect(report.findings.map((finding) => finding.reason)).toEqual(["unbound"]);
    expect(["pending", "ready"]).toContain(statusOf(setup, "first").status);
    expect(statusOf(setup, "first").stale_reason).toBeNull();
    expect(statusOf(setup, "second")).toEqual({ status: "blocked", stale_reason: "dependency_stale" });
    const plan = checkedRow(
      z.object({ status: z.string() }),
      setup.db.query("SELECT status FROM plans WHERE id = 'pl'").get(),
    );
    expect(plan?.status).toBe("active");
  });

  test("a succeeded run without a commit is requeued", async () => {
    const code = repo();
    const setup = seed([{ key: "first" }], code.root);
    setup.db.query("UPDATE plans SET base_commit = ?, branch = 'main' WHERE id = 'pl'").run(code.commit);
    bind(setup, "first", { commit: null });

    const report = await reconcileTruth(setup.db, { now: NOW });
    expect(report.checkedSteps).toBe(0);
    expect(report.unverifiedSteps).toBe(1);
    expect(report.requeuedSteps).toBe(1);
    expect(["pending", "ready"]).toContain(statusOf(setup, "first").status);
    expect(statusOf(setup, "first").stale_reason).toBeNull();
  });

  test("a no-code-change run is a valid binding", async () => {
    const code = repo();
    const setup = seed([{ key: "docs" }], code.root);
    bind(setup, "docs", { noCodeChange: 1 });

    const report = await reconcileTruth(setup.db, { now: NOW });
    expect(report.checkedSteps).toBe(1);
    expect(report.findings).toEqual([]);
    expect(statusOf(setup, "docs").status).toBe("done");
  });

  test("a tree mismatch becomes stale and carries the reason", async () => {
    const code = repo();
    const setup = seed([{ key: "first" }], code.root);
    bind(setup, "first", { commit: code.commit, tree: "0".repeat(40), paths: JSON.stringify(["a.ts"]) });

    const report = await reconcileTruth(setup.db, { now: NOW });
    expect(report.findings.map((finding) => finding.reason)).toEqual(["tree_mismatch"]);
    expect(statusOf(setup, "first")).toEqual({ status: "stale", stale_reason: "tree_mismatch" });
  });

  test("the migration backfills old done rows to unverified", () => {
    const code = repo();
    const old = openDatabase(":memory:", { migrations: MIGRATIONS.filter((entry) => entry.version <= 24) });
    const setup = seed([{ key: "old" }], code.root, old);
    migrate(old, MIGRATIONS);
    expect(statusOf(setup, "old")).toEqual({ status: "unverified", stale_reason: "unbound" });
  });

  test("a declared gate-work change does not stale the step, an undeclared one does", async () => {
    const code = repo({
      "src/capabilities/enforcement/domain/rule-catalog.ts": "export const rules = 1;\n",
      "src/shared/db.ts": "export const schema = 1;\n",
    });
    const setup = seed([{ key: "first" }], code.root);
    bind(setup, "first", { commit: code.commit, tree: code.tree, paths: JSON.stringify([]) });
    writeFileSync(join(code.root, "src/shared/db.ts"), "export const schema = 2;\n");
    git(code.root, ["add", "."]);
    git(code.root, ["commit", "-q", "-m", "gate work"]);
    const approved = await reconcileTruth(setup.db, {
      now: NOW,
      ref: "HEAD",
      approvedPaths: new Set(["src/shared/db.ts"]),
    });
    expect(approved.findings).toEqual([]);
    expect(statusOf(setup, "first").status).toBe("done");

    const undeclared = await reconcileTruth(setup.db, { now: NOW + 1, ref: "HEAD" });
    expect(undeclared.findings.map((finding) => finding.reason)).toEqual(["protected_path_changed"]);
    expect(statusOf(setup, "first").status).toBe("stale");
  });

  test("a done plan reopens when a step loses its truth", () => {
    const code = repo();
    const setup = seed([{ key: "first" }], code.root);
    setup.db.query("UPDATE plans SET status = 'done', final_check_status = 'passed' WHERE id = 'pl'").run();
    const id = setup.ids.get("first");
    if (!id) throw new Error("missing step");
    setup.db.query("UPDATE steps SET status = 'unverified', stale_reason = 'unbound' WHERE id = ?").run(id);
    expect(evaluatePlan(setup.db, "pl", NOW)).toBe("blocked");
  });

  test("the step status exposes stale_reason", async () => {
    const code = repo();
    const setup = seed([{ key: "first" }], code.root);
    bind(setup, "first", { existingRun: false });
    await reconcileTruth(setup.db, { now: NOW });
    const id = setup.ids.get("first");
    if (!id) throw new Error("missing step");
    expect(getStep(setup.db, id)?.stale_reason).toBe("unbound");
  });
});
