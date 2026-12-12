import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createRunWorktree, reapOrphanWorktrees, reapWorktrees } from "#src/capabilities/runs/index.ts";
import { proofState } from "#src/capabilities/truth/application/reconcile.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;
const SEED = 1337;
const TOTAL = 2000;
const CHUNK = 50;
const OUTSIDE = process.env["CONDUCTOR_STRESS"] !== "1";
const ONLY = process.env["CONDUCTOR_STRESS_CASE"] ? Number(process.env["CONDUCTOR_STRESS_CASE"]) : undefined;

const RUN_STATUSES = ["queued", "running", "succeeded", "failed", "uncertain", "cancelled"] as const;
const STEP_STATUSES = [
  "pending",
  "ready",
  "running",
  "verifying",
  "repairing",
  "blocked",
  "stale",
  "done",
  "cancelled",
] as const;
const PLAN_STATUSES = ["active", "paused", "blocked"] as const;
const DAMAGES = ["none", "missing-dir", "missing-branch", "both", "dirty"] as const;
const DECOYS = ["live", "grandchild", "double-fork", "setsid"] as const;
const SHAPES = ["plain", "staged", "deleted", "rename", "collision", "untracked", "node_modules", "ignored"] as const;
const REPLAYS = [
  "no-replay",
  "fast-forward",
  "rebase-clean",
  "rebase-conflict",
  "branch-reset",
  "amend",
  "force-push",
  "two-merges",
] as const;

type RunStatus = (typeof RUN_STATUSES)[number];
type StepStatus = (typeof STEP_STATUSES)[number];
type PlanStatus = (typeof PLAN_STATUSES)[number];
type Damage = (typeof DAMAGES)[number];
type Decoy = (typeof DECOYS)[number];
type Shape = (typeof SHAPES)[number];
type Replay = (typeof REPLAYS)[number];

interface ReplayCase {
  readonly family: "replay";
  readonly id: number;
  readonly replay: Replay;
  readonly step: StepStatus;
  readonly damage: Damage;
  readonly plan: PlanStatus;
}

interface ReaperCase {
  readonly family: "reaper";
  readonly id: number;
  readonly run: RunStatus;
  readonly step: StepStatus;
  readonly plan: PlanStatus;
  readonly damage: Damage;
  readonly decoy: Decoy;
  readonly shape: Shape;
  readonly special: "plain" | "legacy-root" | "outside-group";
}

type StressCase = ReplayCase | ReaperCase;

function lcg(state: number): number {
  return (state * 1664525 + 1013904223) % 4294967296;
}

function buildCases(): StressCase[] {
  const cases: StressCase[] = [];
  let id = 0;
  for (const replay of REPLAYS) {
    for (const step of STEP_STATUSES) {
      for (const damage of DAMAGES) {
        for (const plan of PLAN_STATUSES) {
          cases.push({ family: "replay", id: id++, replay, step, damage, plan });
        }
      }
    }
  }
  const space =
    RUN_STATUSES.length * STEP_STATUSES.length * PLAN_STATUSES.length * DAMAGES.length * DECOYS.length * SHAPES.length;
  const drawn = new Set<number>();
  let state = SEED;
  while (cases.length < TOTAL) {
    state = lcg(state);
    const index = state % space;
    if (drawn.has(index)) continue;
    drawn.add(index);
    const run = RUN_STATUSES[index % RUN_STATUSES.length] ?? "running";
    const step = STEP_STATUSES[Math.floor(index / RUN_STATUSES.length) % STEP_STATUSES.length] ?? "running";
    const plan =
      PLAN_STATUSES[Math.floor(index / (RUN_STATUSES.length * STEP_STATUSES.length)) % PLAN_STATUSES.length] ??
      "active";
    const damage =
      DAMAGES[
        Math.floor(index / (RUN_STATUSES.length * STEP_STATUSES.length * PLAN_STATUSES.length)) % DAMAGES.length
      ] ?? "none";
    const decoy =
      DECOYS[
        Math.floor(index / (RUN_STATUSES.length * STEP_STATUSES.length * PLAN_STATUSES.length * DAMAGES.length)) %
          DECOYS.length
      ] ?? "live";
    const shape =
      SHAPES[
        Math.floor(
          index / (RUN_STATUSES.length * STEP_STATUSES.length * PLAN_STATUSES.length * DAMAGES.length * DECOYS.length),
        ) % SHAPES.length
      ] ?? "plain";
    const ordinal = cases.length;
    const special = ordinal % 97 === 0 ? "legacy-root" : ordinal % 89 === 0 ? "outside-group" : "plain";
    cases.push({ family: "reaper", id: id++, run, step, plan, damage, decoy, shape, special });
  }
  return cases;
}

function tupleHash(item: StressCase): string {
  return item.family === "replay"
    ? `r|${item.replay}|${item.step}|${item.damage}|${item.plan}`
    : `w|${item.run}|${item.step}|${item.plan}|${item.damage}|${item.decoy}|${item.shape}|${item.special}`;
}

class CaseFailure extends Error {
  readonly caseId: number;
  readonly tupleHash: string;
  readonly causeName: string;
  readonly expected: string;
  readonly observed: string;

  constructor(caseId: number, tupleHash: string, causeName: string, expected: string, observed: string) {
    super(`case ${caseId} ${tupleHash}: ${causeName} expected ${expected} observed ${observed}`);
    this.caseId = caseId;
    this.tupleHash = tupleHash;
    this.causeName = causeName;
    this.expected = expected;
    this.observed = observed;
  }
}

const CASES = buildCases();
const HASHES = CASES.map(tupleHash);
const SIGNATURES = CASES.map((item) =>
  item.family === "replay"
    ? `replay:${item.replay}:${item.step}:${item.plan}:${expectedReap(item.step, item.plan)}`
    : `reaper:${item.run}:${item.step}:${item.plan}:${item.damage}:${item.decoy}:${item.shape}:${item.special}`,
);

function expectedReap(step: StepStatus, plan: PlanStatus): "reap" | "keep" {
  if (["blocked", "stale", "done", "cancelled"].includes(step)) return "reap";
  return plan === "paused" ? "reap" : "keep";
}

function git(cwd: string, args: readonly string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${outcome.stderr.toString()}`);
  return outcome.stdout.toString().trim();
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "conductor-stress-"));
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

function commitFile(cwd: string, path: string, text: string): { sha: string; tree: string } {
  const full = join(cwd, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, text);
  git(cwd, ["add", path]);
  git(cwd, ["commit", "-q", "-m", `add ${path}`]);
  return { sha: git(cwd, ["rev-parse", "HEAD"]), tree: git(cwd, ["rev-parse", "HEAD^{tree}"]) };
}

function replayOutcome(root: string, replay: Replay): { valid: boolean } {
  const base = git(root, ["rev-parse", "HEAD"]);
  const original = commitFile(root, "src/a.ts", `a ${replay}`);
  const other = commitFile(root, "src/b.ts", "b");
  const sameTree = git(root, ["commit-tree", original.tree, "-p", base, "-m", "replay"]);
  const otherTree = git(root, ["commit-tree", other.tree, "-p", base, "-m", "changed"]);
  let ref = base;
  if (replay === "no-replay" || replay === "fast-forward") ref = original.sha;
  if (replay === "rebase-clean" || replay === "amend") ref = sameTree;
  if (replay === "rebase-conflict" || replay === "force-push") ref = otherTree;
  if (replay === "two-merges") ref = git(root, ["commit-tree", original.tree, "-p", otherTree, "-m", "merge replay"]);
  const reach = proofState(root, original.sha, original.tree, ref);
  return { valid: reach !== "missing" };
}

let counter = 0;
function seedReaper(
  root: string,
  index: number,
): { db: ReturnType<typeof openDatabase>; planId: string; stepId: string; runId: string } {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws1','ws',?,'{}',?,?)",
  ).run(root, NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES ('se1','ws1','opencode','rt','auto',?,?)",
  ).run(NOW, NOW);
  counter += 1;
  const planId = `pl-${counter}`;
  const stepId = `st-${counter}`;
  const runId = `rn-${counter}`;
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES (?, 'se1', 1, 'stress', 'g', 'active', ?, ?)",
  ).run(planId, NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES (?, ?, 1, ?, 'step', 'd', '[]', '[]', 'running', ?, ?)`,
  ).run(stepId, planId, `k${index}`, NOW, NOW);
  db.query(
    "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES (?, ?, 'se1', 1, 'running', ?, ?)",
  ).run(runId, stepId, NOW, NOW);
  return { db, planId, stepId, runId };
}

function writeShape(worktree: string, index: number, shape: Shape): void {
  writeFileSync(join(worktree, `own-${index}.marker`), `marker-${index}\n`);
  writeFileSync(join(worktree, "shared.txt"), `owner-${index}\n`);
  if (shape === "staged") {
    writeFileSync(join(worktree, "staged.txt"), "staged\n");
    git(worktree, ["add", "staged.txt"]);
  }
  if (shape === "deleted") {
    writeFileSync(join(worktree, "gone.txt"), "gone\n");
    git(worktree, ["add", "gone.txt"]);
    git(worktree, ["commit", "-q", "-m", "gone"]);
    git(worktree, ["rm", "-q", "gone.txt"]);
  }
  if (shape === "rename") {
    writeFileSync(join(worktree, "before.txt"), "before\n");
    git(worktree, ["add", "before.txt"]);
    git(worktree, ["commit", "-q", "-m", "before"]);
    git(worktree, ["mv", "before.txt", "after.txt"]);
  }
  if (shape === "untracked" || shape === "node_modules") {
    const path = shape === "untracked" ? `u-${index}.txt` : join("node_modules", "pkg", "index.js");
    mkdirSync(join(worktree, path, ".."), { recursive: true });
    writeFileSync(join(worktree, path), "x\n");
  }
  if (shape === "ignored") {
    mkdirSync(join(worktree, "ignored"), { recursive: true });
    writeFileSync(join(worktree, "ignored", "secret.txt"), "ignored\n");
  }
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

async function waitDead(pids: readonly number[], timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isAlive(pid))) return true;
    await Bun.sleep(20);
  }
  return pids.every((pid) => !isAlive(pid));
}

function spawnDecoy(decoy: Decoy, cwd: string): number[] {
  if (decoy === "live")
    return [Bun.spawn(["sleep", "300"], { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).pid];
  if (decoy === "setsid") {
    return [
      Bun.spawn(["sleep", "300"], { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true }).pid,
    ];
  }
  const source =
    decoy === "grandchild"
      ? `const c = Bun.spawn(["sleep","300"], { cwd: process.cwd(), stdin: "ignore", stdout: "ignore", stderr: "ignore" }); await Bun.sleep(300000);`
      : `Bun.spawn(["sleep","300"], { cwd: process.cwd(), stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });`;
  return [
    Bun.spawn([process.execPath, "-e", source], { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).pid,
  ];
}

async function runReaperCase(item: ReaperCase, root: string, sentinel: number): Promise<CaseFailure | null> {
  const seed = seedReaper(root, item.id);
  const record = createRunWorktree(seed.db, { root, planId: seed.planId, runId: seed.runId, now: NOW });
  writeShape(record.path, item.id, item.shape);
  const pids = spawnDecoy(item.decoy, record.path);
  if (item.damage === "missing-dir") rmSync(record.path, { recursive: true, force: true });
  if (item.damage === "missing-branch" || item.damage === "both") {
    Bun.spawnSync(["git", "-C", root, "worktree", "remove", "--force", record.path], {
      stdout: "pipe",
      stderr: "pipe",
    });
    Bun.spawnSync(["git", "-C", root, "branch", "-D", record.branch], { stdout: "pipe", stderr: "pipe" });
    if (item.damage === "missing-branch") mkdirSync(record.path, { recursive: true });
  }
  if (item.special === "legacy-root") {
    seed.db.query("UPDATE runs SET worktree_path = ? WHERE id = ?").run(root, seed.runId);
  } else {
    seed.db.query("UPDATE runs SET status = ? WHERE id = ?").run(item.run, seed.runId);
  }
  if (item.special === "legacy-root") {
    // The legacy row points at the root and must be released, which only a
    // terminal step is allowed to reach.
    seed.db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(seed.runId);
    seed.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(seed.stepId);
    seed.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(seed.planId);
  } else {
    seed.db.query("UPDATE steps SET status = ? WHERE id = ?").run(item.step, seed.stepId);
    seed.db.query("UPDATE plans SET status = ? WHERE id = ?").run(item.plan, seed.planId);
  }

  const shouldReap = expectedReap(item.step, item.plan) === "reap" || item.special === "legacy-root";
  reapWorktrees(seed.db, { root, now: NOW });
  reapOrphanWorktrees(seed.db, { root, now: NOW });
  const claim = checkedRow(
    z.object({ worktree_path: z.string().nullable() }),
    seed.db.query("SELECT worktree_path FROM runs WHERE id = ?").get(seed.runId),
  ) ?? { worktree_path: null };
  try {
    if (item.special === "legacy-root") {
      if (claim.worktree_path !== null)
        throw new CaseFailure(item.id, tupleHash(item), "legacy-root-claim", "null", String(claim.worktree_path));
      if (!existsSync(root) || !existsSync(join(root, ".git")))
        throw new CaseFailure(item.id, tupleHash(item), "legacy-root-destroyed", "root intact", "missing");
      if (!isAlive(sentinel))
        throw new CaseFailure(item.id, tupleHash(item), "outside-process-killed", "alive", "dead");
      return null;
    }
    if (shouldReap) {
      if (claim.worktree_path !== null)
        throw new CaseFailure(item.id, tupleHash(item), "claim-survived", "null", claim.worktree_path);
      if (existsSync(record.path))
        throw new CaseFailure(item.id, tupleHash(item), "directory-survived", "gone", "present");
      if (!(await waitDead(pids))) throw new CaseFailure(item.id, tupleHash(item), "decoy-survived", "dead", "alive");
    } else {
      if (claim.worktree_path === null)
        throw new CaseFailure(item.id, tupleHash(item), "live-claim-dropped", "claim", "null");
    }
    if (!isAlive(sentinel)) throw new CaseFailure(item.id, tupleHash(item), "outside-process-killed", "alive", "dead");
    if (existsSync(join(root, "undefined")))
      throw new CaseFailure(item.id, tupleHash(item), "undefined-file", "absent", "present");
    return null;
  } finally {
    for (const pid of pids) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone
        }
      }
    }
    if (claim.worktree_path !== null) {
      try {
        Bun.spawnSync(["git", "-C", root, "worktree", "remove", "--force", record.path], {
          stdout: "pipe",
          stderr: "pipe",
        });
        Bun.spawnSync(["git", "-C", root, "branch", "-D", record.branch], { stdout: "pipe", stderr: "pipe" });
      } catch {
        // best effort cleanup for the next case
      }
      rmSync(record.path, { recursive: true, force: true });
    }
  }
}

function runReplayCase(item: ReplayCase): CaseFailure | null {
  const root = repo();
  try {
    const outcome = replayOutcome(root, item.replay);
    const expectedValid =
      item.replay !== "rebase-conflict" && item.replay !== "branch-reset" && item.replay !== "force-push";
    if (outcome.valid !== expectedValid) {
      return new CaseFailure(item.id, tupleHash(item), "replay-identity", String(expectedValid), String(outcome.valid));
    }
    return null;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function runChunk(cases: StressCase[]): Promise<CaseFailure[]> {
  const failures: CaseFailure[] = [];
  const reaperCases = cases.filter((item) => item.family === "reaper");
  const root = reaperCases.length > 0 ? repo() : "";
  const sentinel =
    reaperCases.length > 0
      ? Bun.spawn(["sleep", "300"], { cwd: root, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).pid
      : 0;
  try {
    for (const item of cases) {
      const failure = item.family === "replay" ? runReplayCase(item) : await runReaperCase(item, root, sentinel);
      if (failure) failures.push(failure);
    }
  } finally {
    if (sentinel > 0) {
      try {
        process.kill(sentinel, "SIGKILL");
      } catch {
        // gone
      }
    }
    if (root) rmSync(root, { recursive: true, force: true });
  }
  return failures;
}

function selectCases(): StressCase[] {
  return ONLY === undefined ? CASES : CASES.filter((item) => item.id === ONLY);
}

describe("the replay and reaper stress matrix", () => {
  test("tuples are provably distinct and coverage has signal", () => {
    expect(HASHES.length).toBe(TOTAL);
    expect(new Set(HASHES).size).toBe(TOTAL);
    const signatures = new Set(SIGNATURES).size;
    expect(signatures).toBeGreaterThan(200);
    console.log(JSON.stringify({ seed: SEED, cases: TOTAL, tuples: new Set(HASHES).size, signatures }));
  });

  if (ONLY !== undefined) {
    test(`case ${ONLY}`, async () => {
      const chosen = selectCases();
      const failures = await runChunk(chosen);
      if (failures.length > 0)
        throw new Error(failures.map((failure) => `${failure.causeName}: ${failure.message}`).join("\n"));
    }, 60_000);
  } else if (!OUTSIDE) {
    for (let start = 0; start < TOTAL; start += CHUNK) {
      test(`stress cases ${start}..${start + CHUNK - 1}`, async () => {
        const failures = await runChunk(CASES.slice(start, start + CHUNK));
        if (failures.length > 0) {
          const summary = failures
            .map(
              (failure) =>
                `${failure.caseId} | ${failure.tupleHash} | ${failure.causeName} | expected ${failure.expected} | observed ${failure.observed}`,
            )
            .join("\n");
          throw new Error(`${failures.length} failure(s) seed ${SEED}:\n${summary}`);
        }
      }, 60_000);
    }
  }

  test("permanent subset: statuses, damage and decoys keep the core invariant", async () => {
    const subset: ReaperCase[] = [];
    let index = 0;
    for (const step of ["done", "blocked", "verifying", "running"] as const) {
      for (const plan of ["active", "paused"] as const) {
        for (const damage of ["none", "missing-dir", "missing-branch"] as const) {
          const decoy = damage === "none" ? "live" : "setsid";
          subset.push({
            family: "reaper",
            id: 900_000 + index,
            run: "succeeded",
            step,
            plan,
            damage,
            decoy,
            shape: "plain",
            special: "plain",
          });
          index += 1;
        }
      }
    }
    const failures = await runChunk(subset);
    if (failures.length > 0) throw new Error(failures.map((failure) => failure.message).join("\n"));
    expect(subset.length).toBeLessThanOrEqual(40);
  }, 60_000);
});
