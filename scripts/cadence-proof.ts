import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { cleanupBranch } from "#src/capabilities/plans/index.ts";
import { type FinishPullRequestPort, type FinishRepo, finishPlan } from "#src/capabilities/truth/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, parseRecord } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

function assertProof(isMet: boolean, message: string): void {
  if (!isMet) throw new Error(`cadence proof failed: ${message}`);
}

interface Proof {
  readonly conductor: Conductor;
  readonly sessionId: string;
  readonly root: string;
  readonly bare: string;
  readonly repo: FinishRepo;
  readonly port: FinishPullRequestPort;
}

function setup(): Proof {
  const root = mkdtempSync(join(tmpdir(), "cadence-proof-"));
  const bare = mkdtempSync(join(tmpdir(), "cadence-proof-remote-"));
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  git(bare, ["init", "--bare", "-q"]);
  git(root, ["remote", "add", "origin", bare]);
  git(root, ["push", "-q", "-u", "origin", "master"]);

  const db = openDatabase(":memory:");
  const clock = new FixedClock(NOW);
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "proof",
    workspaceRoot: root,
    config: {
      ...DEFAULT_CONFIG,
      policy: {
        ...DEFAULT_CONFIG.policy,
        requireVisualEvidence: false,
        requireResearchEvidence: false,
      },
    },
  });
  const workspace = conductor.registerWorkspace({ name: "proof", rootPath: root });
  if (!workspace) throw new Error("cannot register the proof workspace");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
  conductor.attachSession(session.id, "proof");

  const repo: FinishRepo = {
    pushBranch: () => undefined,
    branchHead: (branch) => {
      const run = Bun.spawnSync(["git", "-C", root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
        stdout: "pipe",
        stderr: "pipe",
      });
      return run.exitCode === 0 && run.stdout.toString().trim() ? run.stdout.toString().trim() : null;
    },
    isAncestor: (commit, base) =>
      Bun.spawnSync(["git", "-C", root, "merge-base", "--is-ancestor", commit, base], {
        stdout: "pipe",
        stderr: "pipe",
      }).exitCode === 0,
    deleteLocal: () => undefined,
  };
  const port: FinishPullRequestPort = {
    openOrFind: (input) => Promise.resolve({ number: 1, headSha: input.headSha, url: "proof://pr/1" }),
    gateState: () => Promise.resolve("success"),
    merge: (_prNumber, headSha) => {
      git(root, ["merge", "--no-ff", "--no-edit", headSha]);
      return Promise.resolve(git(root, ["rev-parse", "HEAD"]));
    },
    deleteBranch: () => Promise.resolve(),
  };
  return { conductor, sessionId: session.id, root, bare, repo, port };
}

function commitOnBranch(root: string, branch: string, name: string): void {
  git(root, ["checkout", "-q", branch]);
  writeFileSync(join(root, `${name}.txt`), `${name}\n`);
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", name]);
  git(root, ["checkout", "-q", "master"]);
}

function stepInput(key: string) {
  return {
    key,
    title: key,
    description: "do the work",
    acceptance: [{ kind: "command" as const, command: "true" }],
  };
}

async function check(): Promise<number> {
  const proof = setup();
  const { conductor, sessionId, root, bare, repo, port } = proof;
  const plan = conductor.createPlan({
    sessionId,
    title: "cadence",
    goal: "finish and merge",
    steps: [stepInput("one")],
  });
  commitOnBranch(root, `conductor/${plan.id}`, "work");
  conductor.submitPlan(plan.id);
  const next = conductor.createPlan({
    sessionId,
    title: "next",
    goal: "start after the merge",
    steps: [stepInput("one")],
  });
  let isBlocked = false;
  try {
    conductor.submitPlan(next.id);
  } catch {
    isBlocked = true;
  }
  assertProof(isBlocked, "the next plan activated on an unmerged branch");

  conductor.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
  conductor.db.query("UPDATE plans SET final_check_status = 'passed' WHERE id = ?").run(plan.id);
  git(root, ["push", "-q", "origin", `conductor/${plan.id}`]);
  const branch = `conductor/${plan.id}`;
  const head = repo.branchHead(branch);
  if (!head) throw new Error("proof branch is missing");
  const finished = await finishPlan({
    db: conductor.db,
    planId: plan.id,
    now: NOW,
    port,
    repo,
    waitMs: 0,
  });
  assertProof(finished.merged, `finish refused: ${finished.merged ? "" : finished.reason}`);
  if (!finished.merged) return 1;

  const cleaned = cleanupBranch({
    db: conductor.db,
    root,
    branch,
    planId: plan.id,
    tag: `conductor/${plan.id}@${finished.mergeCommit.slice(0, 12)}`,
    now: NOW,
  });
  assertProof(cleaned.deleted, `cleanup refused: ${cleaned.deleted ? "" : cleaned.reason}`);
  assertProof(
    Bun.spawnSync(["git", "-C", root, "rev-parse", "--verify", branch]).exitCode !== 0,
    "the local branch still exists",
  );
  assertProof(
    Bun.spawnSync(["git", "-C", bare, "rev-parse", "--verify", branch]).exitCode !== 0,
    "the remote branch still exists",
  );
  assertProof(repo.isAncestor(head, "master"), "the head is not reachable from master");
  const auditRow = checkedRow(
    z.object({ after_json: z.string() }),
    conductor.db
      .query("SELECT after_json FROM audit_log WHERE action = 'branch.deleted' AND entity_id = ? LIMIT 1")
      .get(branch),
  );
  assertProof(auditRow !== null, "the branch deletion has no audit row");
  const payload = parseRecord(auditRow?.after_json ?? "{}");
  assertProof(payload["headCommit"] === head, "the audit row lost the head");

  conductor.submitPlan(next.id);
  console.log(`proof: plan ${plan.id} finished, merged, deleted and the next plan activated`);
  console.log(`proof: head ${head} reachable from master ${git(root, ["rev-parse", "master"])}`);
  return 0;
}

async function unmergedFixture(): Promise<number> {
  const proof = setup();
  const { conductor, sessionId, root, repo, port } = proof;
  const plan = conductor.createPlan({
    sessionId,
    title: "unmerged",
    goal: "refuse",
    steps: [stepInput("one")],
  });
  commitOnBranch(root, `conductor/${plan.id}`, "work");
  conductor.submitPlan(plan.id);
  conductor.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
  conductor.db.query("UPDATE plans SET final_check_status = 'passed' WHERE id = ?").run(plan.id);
  const noMerge: FinishPullRequestPort = { ...port, merge: () => Promise.resolve("") };
  const outcome = await finishPlan({ db: conductor.db, planId: plan.id, now: NOW, port: noMerge, repo, waitMs: 0 });
  if (outcome.merged || outcome.kind !== "unmerged") {
    console.error(`the unmerged fixture was not refused: ${JSON.stringify(outcome)}`);
    return 1;
  }
  if (!repo.branchHead(`conductor/${plan.id}`)) {
    console.error("the unmerged fixture deleted the branch");
    return 1;
  }
  console.error(`refused: ${outcome.kind}: ${outcome.reason}; the branch stays`);
  return 1;
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes("--fixture")) {
    const name = argv[argv.indexOf("--fixture") + 1];
    if (name !== "unmerged") {
      console.error(`unknown fixture ${name}`);
      return 1;
    }
    return unmergedFixture();
  }
  return check();
}

process.exit(await main(process.argv.slice(2)));
