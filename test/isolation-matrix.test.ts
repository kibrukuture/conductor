import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRunWorktree,
  listWorktrees,
  mergeRunWorktree,
  reapOrphanWorktrees,
  reapWorktrees,
} from "#src/capabilities/runs/index.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;
const SCENARIO_COUNT = 216;

type Shape = "plain" | "staged" | "deleted" | "rename" | "collision" | "untracked" | "node_modules" | "ignored";
type Transition =
  | "merge-ok"
  | "merge-conflict"
  | "acceptance-fail"
  | "block"
  | "pause"
  | "cancel"
  | "crash"
  | "live-worker";
type ReapShape = "live" | "grandchild" | "double-fork" | "setsid";

const PLANS = [2, 3, 6] as const;
const FILES = [1, 5, 13, 52] as const;
const SHAPES: readonly Shape[] = [
  "plain",
  "staged",
  "deleted",
  "rename",
  "collision",
  "untracked",
  "node_modules",
  "ignored",
];
const TRANSITIONS: readonly Transition[] = [
  "merge-ok",
  "merge-conflict",
  "acceptance-fail",
  "block",
  "pause",
  "cancel",
  "crash",
  "live-worker",
];
const REAP_SHAPES: readonly ReapShape[] = ["live", "grandchild", "double-fork", "setsid"];

function git(cwd: string, args: readonly string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${outcome.stderr.toString()}`);
  return outcome.stdout.toString().trim();
}

function gitOrNull(cwd: string, args: readonly string[]): string | null {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  return outcome.exitCode === 0 ? outcome.stdout.toString().trim() : null;
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "conductor-matrix-"));
  git(dir, ["init", "-q"]);
  git(dir, ["checkout", "-q", "-b", "master"]);
  git(dir, ["config", "user.email", "conductor@local"]);
  git(dir, ["config", "user.name", "Conductor"]);
  writeFileSync(join(dir, ".gitignore"), ".conductor/\nignored/\n");
  writeFileSync(join(dir, "base.txt"), "base\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "base"]);
  return dir;
}

interface PlanCase {
  readonly db: Database;
  readonly planId: string;
  readonly stepId: string;
  readonly runId: string;
  readonly worktree: string;
}

function seedPlan(db: Database, root: string, scenario: string, index: number): PlanCase {
  const suffix = `${scenario}-${index}`;
  const planId = `pl-${suffix}`;
  const stepId = `st-${suffix}`;
  const runId = `rn-${suffix}`;
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES (?, ?, 1, 'iso', 'goal', 'active', ?, ?)",
  ).run(planId, "se1", NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES (?, ?, 1, ?, 'step', 'does it', ?, '[]', 'running', ?, ?)`,
  ).run(stepId, planId, runId, JSON.stringify([{ kind: "command", command: "sh -c 'exit 0'" }]), NOW, NOW);
  db.query(
    "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES (?, ?, ?, 1, 'running', ?, ?)",
  ).run(runId, stepId, "se1", NOW, NOW);
  const worktree = createRunWorktree(db, { root, planId, runId, now: NOW }).path;
  return { db, planId, stepId, runId, worktree };
}

function initDb(db: Database, root: string): void {
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws1', 'ws', ?, '{}', ?, ?)",
  ).run(root, NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES ('se1', 'ws1', 'opencode', 'rt', 'auto', ?, ?)",
  ).run(NOW, NOW);
}

function writeMany(worktree: string, planIndex: number, count: number): void {
  for (let file = 0; file < count; file++) {
    const path = join(worktree, `plan-${planIndex}`, `file-${file}.txt`);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `plan-${planIndex} file ${file}\n`);
  }
  writeFileSync(join(worktree, `plan-${planIndex}.marker`), `marker-${planIndex}\n`);
}

function applyShape(worktree: string, planIndex: number, files: number, shape: Shape): void {
  writeMany(worktree, planIndex, files);
  if (shape === "deleted") {
    writeFileSync(join(worktree, "delete-me.txt"), "delete\n");
    git(worktree, ["add", "delete-me.txt"]);
    git(worktree, ["commit", "-q", "-m", "add delete-me"]);
    git(worktree, ["rm", "-q", "delete-me.txt"]);
  }
  if (shape === "rename") {
    writeFileSync(join(worktree, "before.txt"), "rename\n");
    git(worktree, ["add", "before.txt"]);
    git(worktree, ["commit", "-q", "-m", "add before"]);
    git(worktree, ["mv", "before.txt", "after.txt"]);
  }
  if (shape === "collision") {
    writeFileSync(join(worktree, "shared.txt"), `owner-${planIndex}\n`);
  }
  if (shape === "untracked") {
    writeFileSync(join(worktree, `untracked-${planIndex}.txt`), "untracked\n");
  }
  if (shape === "node_modules") {
    mkdirSync(join(worktree, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(worktree, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  }
  if (shape === "ignored") {
    mkdirSync(join(worktree, "ignored"), { recursive: true });
    writeFileSync(join(worktree, "ignored", "secret.txt"), "ignored\n");
  }
}

function commitPlan(worktree: string, planIndex: number): void {
  const paths = [`plan-${planIndex}`, `plan-${planIndex}.marker`].filter((path) => existsSync(join(worktree, path)));
  if (paths.length > 0) git(worktree, ["add", "--", ...paths]);
  if (existsSync(join(worktree, "shared.txt"))) git(worktree, ["add", "shared.txt"]);
  git(worktree, ["commit", "-q", "-m", "work", "--allow-empty"]);
}

function spawnDecoy(shape: ReapShape, worktree: string, tag: string): number[] {
  if (shape === "live") {
    const proc = Bun.spawn(["sleep", "300"], { cwd: worktree, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    return [proc.pid];
  }
  if (shape === "setsid") {
    const proc = Bun.spawn(["sleep", "300"], {
      cwd: worktree,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    return [proc.pid];
  }
  if (shape === "grandchild") {
    const source = `
const child = Bun.spawn(["sleep", "300"], { cwd: process.cwd(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
await Bun.write("/tmp/${tag}", String(child.pid));
await Bun.sleep(300000);
`;
    const proc = Bun.spawn([process.execPath, "-e", source], {
      cwd: worktree,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    return [proc.pid];
  }
  const source = `
const child = Bun.spawn(["sleep", "300"], { cwd: process.cwd(), stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
await Bun.write("/tmp/${tag}", String(child.pid));
`;
  Bun.spawn([process.execPath, "-e", source], {
    cwd: worktree,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  return [];
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  if (state.exitCode !== 0) return false;
  const text = state.stdout.toString().trim();
  return text.length > 0 && !text.startsWith("Z");
}

async function waitDead(pids: readonly number[], timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isAlive(pid))) return true;
    await Bun.sleep(50);
  }
  return pids.every((pid) => !isAlive(pid));
}

function advancePlan(root: string, planId: string, path: string, text: string): void {
  const branch = `conductor/${planId}`;
  if (!gitOrNull(root, ["rev-parse", "--verify", `refs/heads/${branch}`])) {
    git(root, ["branch", branch, "HEAD"]);
  }
  const temp = mkdtempSync(join(tmpdir(), "conductor-advance-"));
  git(root, ["worktree", "add", "-q", temp, branch]);
  writeFileSync(join(temp, path), text);
  git(temp, ["add", "--", path]);
  git(temp, ["commit", "-q", "-m", `advance ${path}`]);
  git(root, ["worktree", "remove", "--force", temp]);
}

function scenario(index: number): {
  plans: number;
  files: number;
  shape: Shape;
  transition: Transition;
  reap: ReapShape;
} {
  return {
    plans: PLANS[index % PLANS.length] ?? 2,
    files: FILES[(index * 7) % FILES.length] ?? 1,
    shape: SHAPES[(index * 5) % SHAPES.length] ?? "plain",
    transition: TRANSITIONS[(index * 11) % TRANSITIONS.length] ?? "merge-ok",
    reap: REAP_SHAPES[index % REAP_SHAPES.length] ?? "live",
  };
}

function leftovers(root: string, planIds: readonly string[]): { worktrees: number; branches: number } {
  const worktrees = listWorktrees(root).filter((entry) => entry.path.includes(join(".conductor", "worktrees"))).length;
  const branches = planIds
    .flatMap((planId) => gitOrNull(root, ["branch", "--list", `conductor/${planId}-run-*`])?.split("\n") ?? [])
    .filter(Boolean).length;
  return { worktrees, branches };
}

describe("the isolation matrix", () => {
  test(`${SCENARIO_COUNT} generated scenarios keep plans apart and leave nothing behind`, async () => {
    const root = repo();
    const db = openDatabase(":memory:");
    initDb(db, root);
    const table: string[] = [];
    for (let index = 0; index < SCENARIO_COUNT; index++) {
      const config = scenario(index);
      const scenarioId = `sc${String(index).padStart(3, "0")}`;
      const cases: PlanCase[] = [];
      const planIds: string[] = [];
      for (let planIndex = 0; planIndex < config.plans; planIndex++) {
        const caseData = seedPlan(db, root, scenarioId, planIndex);
        cases.push(caseData);
        planIds.push(caseData.planId);
        applyShape(caseData.worktree, planIndex, config.files, config.shape);
      }
      // No worktree may see another plan's marker file or collision content.
      for (let planIndex = 0; planIndex < config.plans; planIndex++) {
        const worktree = cases[planIndex]?.worktree ?? "";
        for (let other = 0; other < config.plans; other++) {
          if (other === planIndex) continue;
          expect(existsSync(join(worktree, `plan-${other}.marker`))).toBe(false);
        }
        if (config.shape === "collision") {
          expect(readFileSync(join(worktree, "shared.txt"), "utf8").trim()).toBe(`owner-${planIndex}`);
        }
      }

      let decoyPids: number[] = [];
      let expected = "reaped";
      if (config.transition === "live-worker") {
        decoyPids = spawnDecoy(config.reap, cases[0]?.worktree ?? "", `${scenarioId}-${process.pid}`);
      }
      if (
        config.transition === "merge-ok" ||
        config.transition === "merge-conflict" ||
        config.transition === "acceptance-fail"
      ) {
        for (const [planIndex, caseData] of cases.entries()) commitPlan(caseData.worktree, planIndex);
      }
      if (config.transition === "merge-conflict") {
        for (const caseData of cases) {
          advancePlan(root, caseData.planId, "conflict.txt", "plan side\n");
          writeFileSync(join(caseData.worktree, "conflict.txt"), "worktree side\n");
          git(caseData.worktree, ["add", "conflict.txt"]);
          git(caseData.worktree, ["commit", "-q", "-m", "conflict"]);
        }
      }
      if (config.transition === "acceptance-fail") {
        for (const caseData of cases) {
          caseData.db
            .query("UPDATE steps SET acceptance_json = ? WHERE id = ?")
            .run(JSON.stringify([{ kind: "command", command: "sh -c 'exit 1'" }]), caseData.stepId);
        }
      }

      const observed: string[] = [];
      for (const caseData of cases) {
        if (
          config.transition === "merge-ok" ||
          config.transition === "merge-conflict" ||
          config.transition === "acceptance-fail"
        ) {
          const merged = await mergeRunWorktree(caseData.db, {
            root,
            planId: caseData.planId,
            runId: caseData.runId,
            now: NOW,
            verifyAcceptance: true,
          });
          observed.push(merged.merged ? "merged" : merged.kind);
          caseData.db
            .query("UPDATE runs SET status = ? WHERE id = ?")
            .run(merged.merged ? "succeeded" : "failed", caseData.runId);
          // Verification marks the step done after a merge, or blocked when the
          // merge fails. The reaper is step-terminal, so the matrix does the same.
          caseData.db
            .query("UPDATE steps SET status = ? WHERE id = ?")
            .run(merged.merged ? "done" : "blocked", caseData.stepId);
        }
        if (config.transition === "block") {
          caseData.db.query("UPDATE steps SET status = 'blocked' WHERE id = ?").run(caseData.stepId);
          observed.push("blocked");
        }
        if (config.transition === "pause") {
          caseData.db.query("UPDATE plans SET status = 'paused' WHERE id = ?").run(caseData.planId);
          observed.push("paused");
        }
        if (config.transition === "cancel") {
          caseData.db.query("UPDATE plans SET status = 'cancelled' WHERE id = ?").run(caseData.planId);
          observed.push("cancelled");
        }
        if (config.transition === "crash") {
          caseData.db.query("DELETE FROM runs WHERE id = ?").run(caseData.runId);
          observed.push("crashed");
        }
        if (config.transition === "live-worker") {
          caseData.db.query("UPDATE steps SET status = 'blocked' WHERE id = ?").run(caseData.stepId);
          observed.push("blocked");
        }
      }
      const untrackedDirt = config.shape === "untracked" || config.shape === "node_modules";
      if (config.transition === "merge-ok") expected = untrackedDirt ? "dirty" : "merged";
      if (config.transition === "merge-conflict") expected = untrackedDirt ? "dirty" : "conflict";
      if (config.transition === "acceptance-fail") expected = untrackedDirt ? "dirty" : "acceptance";
      if (config.transition === "block") expected = "blocked";
      if (config.transition === "pause") expected = "paused";
      if (config.transition === "cancel") expected = "cancelled";
      if (config.transition === "crash") expected = "crashed";
      if (config.transition === "live-worker") expected = "blocked";
      expect({ index, config, observed }).toEqual({ index, config, observed: cases.map(() => expected) });

      for (const caseData of cases) {
        reapWorktrees(caseData.db, { root, now: NOW });
      }
      reapOrphanWorktrees(db, { root, now: NOW });
      const after = leftovers(root, planIds);
      const pidsGone = await waitDead(decoyPids);
      table.push(
        `${scenarioId},${config.plans} plans,${config.files} files,${config.shape},${config.transition},${expected},${observed[0] ?? "-"},${after.worktrees},${after.branches},${pidsGone ? 0 : decoyPids.length}`,
      );
      expect(after.worktrees).toBe(0);
      expect(after.branches).toBe(0);
      expect(pidsGone).toBe(true);
      expect(
        existsSync(join(root, ".conductor", "worktrees")) ? readdirSync(join(root, ".conductor", "worktrees")) : [],
      ).toEqual([]);
    }
    console.log(`scenario,plans,files,shape,transition,expected,observed,worktrees,branches,pids\n${table.join("\n")}`);
    expect(table.length).toBe(SCENARIO_COUNT);
  }, 900_000);

  test("a crash leaves thirty worktrees and the startup sweep clears every one", () => {
    const root = repo();
    const db = openDatabase(":memory:");
    const base = git(root, ["rev-parse", "HEAD"]);
    for (let index = 0; index < 30; index++) {
      const path = join(root, ".conductor", "worktrees", "crash", `w${index}`);
      git(root, ["worktree", "add", "-q", "-b", `conductor/crash-run-${index}`, path, base]);
    }
    expect(listWorktrees(root).filter((entry) => entry.path.includes(join(".conductor", "worktrees"))).length).toBe(30);
    reapOrphanWorktrees(db, { root, now: NOW });
    expect(listWorktrees(root).filter((entry) => entry.path.includes(join(".conductor", "worktrees"))).length).toBe(0);
    expect(existsSync(join(root, ".conductor", "worktrees"))).toBe(false);
    const branches = gitOrNull(root, ["branch", "--list", "conductor/crash-run-*"]) ?? "";
    expect(branches.trim()).toBe("");
  }, 120_000);
});
