import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGraph } from "#src/capabilities/plans/application/graph/graph-store.ts";
import { type CampaignRow } from "#src/capabilities/campaigns/index.ts";
import type { PlanRow } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

export interface ProofSource {
  readonly dbPath: string;
  readonly workspaceRoot: string;
}

export interface ProofPlans {
  readonly rootA: PlanRow;
  readonly rootB: PlanRow;
  readonly join: PlanRow;
  readonly dependentA: PlanRow;
  readonly dependentB: PlanRow;
}

export interface ProofHarness {
  readonly root: string;
  readonly dbPath: string;
  readonly workspaceRoot: string;
  readonly conductor: Conductor;
  readonly campaign: CampaignRow;
  readonly plans: ProofPlans;
  restart(): Conductor;
  cleanup(): void;
}

const NOW = 1_700_000_000_000;

function git(root: string, args: readonly string[]): void {
  const outcome = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) throw new Error(outcome.stderr.toString());
}

function prepareWorkspace(source: ProofSource | undefined, workspaceRoot: string): void {
  if (source && existsSync(source.workspaceRoot)) {
    mkdirSync(workspaceRoot, { recursive: true });
    git(workspaceRoot, ["clone", "--local", "--quiet", source.workspaceRoot, "."]);
    return;
  }
  mkdirSync(workspaceRoot, { recursive: true });
  git(workspaceRoot, ["init", "--quiet", "--initial-branch=master"]);
  git(workspaceRoot, ["config", "user.email", "proof@conductor.local"]);
  git(workspaceRoot, ["config", "user.name", "Conductor Proof"]);
  writeFileSync(join(workspaceRoot, "README.md"), "graph proof\n");
  git(workspaceRoot, ["add", "."]);
  git(workspaceRoot, ["commit", "--quiet", "-m", "proof base"]);
}

/**
 * A throwaway copy of the database and workspace with the five proof plans:
 * two independent roots, one join over both, and two dependents of the join.
 */
export function createProofHarness(source?: ProofSource): ProofHarness {
  const root = mkdtempSync(join(tmpdir(), "conductor-graph-proof-"));
  const dbPath = join(root, "conductor.db");
  if (source && existsSync(source.dbPath)) copyFileSync(source.dbPath, dbPath);
  const workspaceRoot = join(root, "workspace");
  prepareWorkspace(source, workspaceRoot);

  const db = openDatabase(dbPath);
  const clock = new FixedClock(NOW);
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("proof-rt", "proof");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "graph-proof",
    workspaceRoot,
    config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, repoGateCommand: "true", graphAdmission: true } },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "proof", rootPath: workspaceRoot }),
    "workspace",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "proof-rt" });
  conductor.attachSession(session.id, "proof");
  const campaign = conductor.startCampaign({
    workspaceId: workspace.id,
    sessionId: session.id,
    goal: "graph proof",
    maxPlans: 10,
  });
  db.query("UPDATE campaigns SET mode = 'graph' WHERE id = ?").run(campaign.id);

  const makePlan = (key: string, title: string) =>
    conductor.createPlan({
      sessionId: session.id,
      title,
      goal: title,
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
        },
      ],
      campaignId: campaign.id,
      contractKey: key,
      surfaces: [`src/${key}.ts`],
    });

  const rootA = makePlan("root-a", "root A");
  const rootB = makePlan("root-b", "root B");
  const joinPlan = makePlan("join", "join");
  const dependentA = makePlan("dependent-a", "dependent A");
  const dependentB = makePlan("dependent-b", "dependent B");
  createGraph(db, {
    campaignId: campaign.id,
    edges: [
      { fromPlanId: joinPlan.id, toPlanId: rootA.id, kind: "depends_on" },
      { fromPlanId: joinPlan.id, toPlanId: rootB.id, kind: "depends_on" },
      { fromPlanId: dependentA.id, toPlanId: joinPlan.id, kind: "depends_on" },
      { fromPlanId: dependentB.id, toPlanId: joinPlan.id, kind: "depends_on" },
    ],
    now: clock.now(),
  });

  return {
    root,
    dbPath,
    workspaceRoot,
    conductor,
    campaign,
    plans: { rootA, rootB, join: joinPlan, dependentA, dependentB },
    restart: () =>
      new Conductor({
        db,
        clock,
        runtime,
        ownerId: "graph-proof-restart",
        workspaceRoot,
        config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, repoGateCommand: "true", graphAdmission: true } },
      }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
