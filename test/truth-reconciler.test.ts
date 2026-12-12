import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ensurePlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import { reconcileTruth, verifyTruthChain } from "#src/capabilities/truth/index.ts";
import { evaluatePlan } from "#src/engine/domain/plans.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function git(dir: string, args: string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${outcome.stderr.toString()}`);
  }
  return outcome.stdout.toString().trim();
}

interface Repo {
  readonly dir: string;
  readonly base: string;
}

function repo(): Repo {
  const dir = mkdtempSync(join(tmpdir(), "conductor-truth-"));
  git(dir, ["init", "-q"]);
  git(dir, ["checkout", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "conductor@local"]);
  git(dir, ["config", "user.name", "Conductor"]);
  writeFileSync(join(dir, "base.txt"), "base");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "base"]);
  return { dir, base: git(dir, ["rev-parse", "HEAD"]) };
}

interface Commit {
  readonly sha: string;
  readonly tree: string;
  readonly paths: string[];
}

function commitFile(target: Repo, path: string, content: string, message = `add ${path}`): Commit {
  const full = join(target.dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  git(target.dir, ["add", path]);
  git(target.dir, ["commit", "-q", "-m", message]);
  const sha = git(target.dir, ["rev-parse", "HEAD"]);
  return {
    sha,
    tree: git(target.dir, ["rev-parse", "HEAD^{tree}"]),
    paths: [path],
  };
}

/** Conductor's own repository, where its gate sources are protected too. */
function conductorRepo(): Repo {
  const target = repo();
  commitFile(target, "src/capabilities/enforcement/domain/rule-catalog.ts", "rules");
  commitFile(target, "conductor.json", '{"a":1}');
  commitFile(target, "src/shared/db.ts", "schema");
  return target;
}

function revert(target: Repo, sha: string): string {
  git(target.dir, ["revert", "--no-edit", sha]);
  return git(target.dir, ["rev-parse", "HEAD"]);
}

interface StepSeed {
  readonly key: string;
  readonly status: string;
  readonly deps?: string[];
  readonly acceptance?: unknown[];
}

interface Seed {
  readonly db: Database;
  readonly root: string;
  readonly planId: string;
  readonly sessionId: string;
  readonly steps: Map<string, string>;
}

function seed(steps: StepSeed[], root = mkdtempSync(join(tmpdir(), "conductor-workspace-"))): Seed {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES (?, ?, ?, '{}', ?, ?)",
  ).run("ws1", "ws", root, NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES (?, ?, 'opencode', 'rt1', 'auto', ?, ?)",
  ).run("se1", "ws1", NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES (?, ?, 1, 'truth', 'goal', 'active', ?, ?)",
  ).run("pl1", "se1", NOW, NOW);
  ensurePlanFinish(db, "pl1", NOW);
  const ids = new Map<string, string>();
  for (const step of steps) {
    const id = `st-${step.key}`;
    ids.set(step.key, id);
    db.query(
      `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
       VALUES (?, 'pl1', 1, ?, ?, 'does the thing', ?, ?, ?, ?, ?)`,
    ).run(
      id,
      step.key,
      step.key,
      JSON.stringify(step.acceptance ?? [{ kind: "command", command: "true" }]),
      JSON.stringify(step.deps ?? []),
      step.status,
      NOW,
      NOW,
    );
  }
  return { db, root, planId: "pl1", sessionId: "se1", steps: ids };
}

interface RunSeed {
  readonly step: string;
  readonly commit: Commit | null;
  readonly resultCommit?: string | null;
  readonly resultTree?: string | null;
  readonly paths?: string[] | null;
  readonly noCodeChange?: number;
}

function bindRun(target: Seed, seedRun: RunSeed): void {
  const stepId = target.steps.get(seedRun.step);
  if (!stepId) throw new Error(`no step ${seedRun.step}`);
  target.db
    .query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, result_commit, result_tree, changed_paths_json, no_code_change, created_at, updated_at)
     VALUES (?, ?, ?, 1, 'succeeded', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `rn-${seedRun.step}`,
      stepId,
      target.sessionId,
      seedRun.resultCommit !== undefined ? seedRun.resultCommit : (seedRun.commit?.sha ?? null),
      seedRun.resultTree !== undefined ? seedRun.resultTree : (seedRun.commit?.tree ?? null),
      seedRun.paths === null ? null : JSON.stringify(seedRun.paths ?? seedRun.commit?.paths ?? []),
      seedRun.noCodeChange ?? 0,
      NOW,
      NOW,
    );
}

function statusOf(target: Seed, key: string): string {
  const id = mustExist(target.steps.get(key), "step");
  return mustExist(
    checkedRow(z.object({ status: z.string() }), target.db.query("SELECT status FROM steps WHERE id = ?").get(id)),
    "row",
  ).status;
}

describe("truth reconciler", () => {
  test("a clean history leaves done steps done", async () => {
    const target = repo();
    const seedData = seed([{ key: "first", status: "done" }], target.dir);
    const step = commitFile(target, "src/a.ts", "a");
    bindRun(seedData, { step: "first", commit: step });

    const report = await reconcileTruth(seedData.db, { now: NOW });
    expect(report.checkedSteps).toBe(1);
    expect(report.staleSteps).toBe(0);
    expect(report.blockedSteps).toBe(0);
    expect(report.findings).toEqual([]);
    expect(statusOf(seedData, "first")).toBe("done");
    expect(verifyTruthChain(seedData.db, seedData.steps.get("first") ?? null)).toEqual([]);
  });

  test("a revert marks the step stale, chains truth events and blocks dependents", async () => {
    const target = repo();
    const seedData = seed(
      [
        { key: "first", status: "done" },
        { key: "second", status: "pending", deps: ["first"] },
        { key: "third", status: "ready", deps: ["second"] },
      ],
      target.dir,
    );
    const step = commitFile(target, "src/a.ts", "a");
    bindRun(seedData, { step: "first", commit: step });
    const revertSha = revert(target, step.sha);

    const report = await reconcileTruth(seedData.db, { now: NOW });
    expect(report.checkedSteps).toBe(1);
    expect(report.staleSteps).toBe(1);
    expect(report.blockedSteps).toBe(2);
    expect(report.findings.map((finding) => finding.reason)).toEqual(["reverted"]);
    expect(report.findings[0]?.detail).toContain(revertSha);
    expect(statusOf(seedData, "first")).toBe("stale");
    expect(statusOf(seedData, "second")).toBe("blocked");
    expect(statusOf(seedData, "third")).toBe("blocked");

    const stepId = seedData.steps.get("first") ?? null;
    const events = checkedRows(
      z.object({ event: z.string(), prev_hash: z.string().nullable(), hash: z.string() }),
      seedData.db
        .query("SELECT event, prev_hash, hash FROM truth_events WHERE step_id = ? ORDER BY created_at, rowid")
        .all(stepId),
    );
    expect(events.map((event) => event.event)).toEqual(["step.truth_drift_detected", "step.stale"]);
    expect(events[0]?.prev_hash).toBeNull();
    expect(events[1]?.prev_hash).toBe(events[0]?.hash);
    expect(verifyTruthChain(seedData.db, stepId)).toEqual([]);

    const second = await reconcileTruth(seedData.db, { now: NOW + 1 });
    expect(second.staleSteps).toBe(0);
    expect(second.blockedSteps).toBe(0);
    expect(statusOf(seedData, "first")).toBe("stale");
  });

  test("a commit that disappeared is stale", async () => {
    const target = repo();
    const seedData = seed([{ key: "missing", status: "done" }], target.dir);
    bindRun(seedData, { step: "missing", commit: null, resultCommit: "f".repeat(40), resultTree: null, paths: [] });

    const report = await reconcileTruth(seedData.db, { now: NOW });
    expect(report.findings.map((finding) => finding.reason)).toEqual(["commit_missing"]);
    expect(statusOf(seedData, "missing")).toBe("stale");
  });

  test("a commit outside the ref is stale", async () => {
    const target = repo();
    const seedData = seed([{ key: "side", status: "done" }], target.dir);
    git(target.dir, ["checkout", "-q", "-b", "side"]);
    const side = commitFile(target, "side.txt", "side");
    git(target.dir, ["checkout", "-q", "main"]);
    bindRun(seedData, { step: "side", commit: side });

    const report = await reconcileTruth(seedData.db, { now: NOW });
    expect(report.findings.map((finding) => finding.reason)).toEqual(["commit_unreachable"]);
    expect(statusOf(seedData, "side")).toBe("stale");
  });

  test("a wrong tree is stale; the commit is authoritative for its own paths", async () => {
    const target = repo();
    const seedData = seed(
      [
        { key: "tree", status: "done" },
        { key: "paths", status: "done" },
      ],
      target.dir,
    );
    const treeStep = commitFile(target, "src/tree.ts", "tree");
    const pathStep = commitFile(target, "src/paths.ts", "paths");
    bindRun(seedData, { step: "tree", commit: treeStep, resultTree: "0".repeat(40) });
    bindRun(seedData, { step: "paths", commit: pathStep, paths: ["src/elsewhere.ts"] });

    const report = await reconcileTruth(seedData.db, { now: NOW });
    expect(report.findings.map((finding) => finding.reason)).toEqual(["tree_mismatch"]);
    expect(statusOf(seedData, "tree")).toBe("stale");
    // A remembered path list is bookkeeping; the immutable commit is the claim.
    expect(statusOf(seedData, "paths")).toBe("done");
  });

  test("a later declaration can approve the path a step tripped over", async () => {
    const target = conductorRepo();
    const seedData = seed([{ key: "first", status: "done" }], target.dir);
    const step = commitFile(target, "src/a.ts", "a");
    bindRun(seedData, { step: "first", commit: step });
    commitFile(target, "conductor.json", "{}", "change the policy");
    await reconcileTruth(seedData.db, { now: NOW });
    expect(statusOf(seedData, "first")).toBe("stale");

    commitFile(
      target,
      "docs/note.md",
      "policy note",
      "record the policy intent\n\nConductor-Gate-Work: conductor.json approval",
    );
    const report = await reconcileTruth(seedData.db, { now: NOW + 1 });
    expect(report.reprovenSteps).toBe(1);
    expect(statusOf(seedData, "first")).toBe("done");
  });

  test("a stale step is re-proven once an approved gate change explains it", async () => {
    const target = conductorRepo();
    const seedData = seed(
      [
        { key: "first", status: "done" },
        { key: "next", status: "pending", deps: ["first"] },
      ],
      target.dir,
    );
    const step = commitFile(target, "src/a.ts", "a");
    bindRun(seedData, { step: "first", commit: step });
    commitFile(target, "src/shared/db.ts", "gate", "edit the gate");
    await reconcileTruth(seedData.db, { now: NOW });
    expect(statusOf(seedData, "first")).toBe("stale");
    expect(statusOf(seedData, "next")).toBe("blocked");

    commitFile(
      target,
      "src/shared/db.ts",
      "gate 2",
      "edit the gate again\n\nConductor-Gate-Work: intentional schema change",
    );
    const report = await reconcileTruth(seedData.db, { now: NOW });
    expect(report.reprovenSteps).toBe(1);
    expect(statusOf(seedData, "first")).toBe("done");
    expect(statusOf(seedData, "next")).toBe("ready");
    const plan = mustExist(
      checkedRow(
        z.object({ status: z.string() }),
        seedData.db.query("SELECT status FROM plans WHERE id = 'pl1'").get(),
      ),
      "plan",
    );
    expect(plan.status).toBe("active");
  });

  test("a protected file changed after the commit is stale", async () => {
    const target = conductorRepo();
    const seedData = seed([{ key: "gated", status: "done" }], target.dir);
    const step = commitFile(target, "src/a.ts", "a");
    bindRun(seedData, { step: "gated", commit: step });
    commitFile(target, "src/shared/db.ts", "gate", "edit the gate");

    const report = await reconcileTruth(seedData.db, { now: NOW });
    expect(report.findings.map((finding) => finding.reason)).toEqual(["protected_path_changed"]);
    expect(report.findings[0]?.detail).toContain("src/shared/db.ts");
    expect(statusOf(seedData, "gated")).toBe("stale");
  });

  test("acceptance is only re-run when asked, and a failure is stale", async () => {
    const target = repo();
    const seedData = seed(
      [{ key: "replay", status: "done", acceptance: [{ kind: "command", command: "false" }] }],
      target.dir,
    );
    const step = commitFile(target, "src/a.ts", "a");
    bindRun(seedData, { step: "replay", commit: step });

    const quiet = await reconcileTruth(seedData.db, { now: NOW });
    expect(quiet.staleSteps).toBe(0);
    expect(statusOf(seedData, "replay")).toBe("done");

    const loud = await reconcileTruth(seedData.db, { now: NOW, verifyAcceptance: true, timeoutMs: 5_000 });
    expect(loud.findings.map((finding) => finding.reason)).toEqual(["acceptance_failed"]);
    expect(statusOf(seedData, "replay")).toBe("stale");
  });

  test("a done step without a commit binding becomes unverified", async () => {
    const target = repo();
    const seedData = seed([{ key: "unbound", status: "done" }], target.dir);
    bindRun(seedData, { step: "unbound", commit: null, resultCommit: null, resultTree: null, paths: null });

    const report = await reconcileTruth(seedData.db, { now: NOW });
    expect(report.checkedSteps).toBe(0);
    expect(report.unboundSteps).toBe(1);
    expect(report.unverifiedSteps).toBe(1);
    expect(report.findings.map((finding) => finding.reason)).toEqual(["unbound"]);
    expect(statusOf(seedData, "unbound")).toBe("unverified");
  });

  test("done and cancelled dependents are untouched; the rest of the chain is blocked", async () => {
    const target = repo();
    const seedData = seed(
      [
        { key: "root", status: "done" },
        { key: "done-child", status: "done", deps: ["root"] },
        { key: "cancelled-child", status: "cancelled", deps: ["root"] },
        { key: "leaf", status: "pending", deps: ["done-child"] },
      ],
      target.dir,
    );
    const root = commitFile(target, "src/root.ts", "root");
    const child = commitFile(target, "src/child.ts", "child");
    bindRun(seedData, { step: "root", commit: root });
    bindRun(seedData, { step: "done-child", commit: child });
    revert(target, root.sha);

    const report = await reconcileTruth(seedData.db, { now: NOW });
    expect(report.findings.map((finding) => finding.reason)).toEqual(["reverted"]);
    expect(statusOf(seedData, "root")).toBe("stale");
    expect(statusOf(seedData, "done-child")).toBe("done");
    expect(statusOf(seedData, "cancelled-child")).toBe("cancelled");
    expect(statusOf(seedData, "leaf")).toBe("blocked");
  });

  test("a step waiting on a dependency does not block its plan", () => {
    const target = repo();
    const seedData = seed(
      [
        { key: "first", status: "done" },
        { key: "waiting", status: "blocked", deps: ["first"] },
        { key: "free", status: "ready" },
      ],
      target.dir,
    );
    const step = commitFile(target, "src/a.ts", "a");
    bindRun(seedData, { step: "first", commit: step });
    seedData.db
      .query("UPDATE steps SET stale_reason = 'dependency_stale' WHERE id = ?")
      .run(mustExist(seedData.steps.get("waiting"), "step"));

    expect(evaluatePlan(seedData.db, "pl1", NOW)).toBe("active");
  });

  test("a tampered chain is detected", async () => {
    const target = repo();
    const seedData = seed([{ key: "first", status: "done" }], target.dir);
    const step = commitFile(target, "src/a.ts", "a");
    bindRun(seedData, { step: "first", commit: step });
    revert(target, step.sha);
    await reconcileTruth(seedData.db, { now: NOW });

    const stepId = seedData.steps.get("first") ?? null;
    seedData.db.query('UPDATE truth_events SET payload_json = \'{"reason":"edited"}\' WHERE step_id = ?').run(stepId);
    const issues = verifyTruthChain(seedData.db, stepId);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]?.detail).toContain("expected");
  });
});
