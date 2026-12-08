import { buildConductor } from "#src/app/cli/setup.ts";
import { finishPlan, GitHubPullRequestPort, GitPlanRepo } from "#src/capabilities/truth/index.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = Date.now();

function fixtureDb(): ReturnType<typeof openDatabase> {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws', 'ws', '/tmp', '{}', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se', 'ws', 'opencode', 'rt', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, branch, final_check_status, created_at, updated_at)
     VALUES ('pl-fixture', 'se', 1, 'fixture', 'goal', 'done', 'conductor/pl-fixture', 'passed', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st-one', 'pl-fixture', 1, 'one', 'one', 'd', '[]', '[]', 'done', ?, ?)`,
  ).run(NOW, NOW);
  return db;
}

async function unmergedFixture(): Promise<number> {
  const outcome = await finishPlan({
    db: fixtureDb(),
    planId: "pl-fixture",
    now: NOW,
    waitMs: 0,
    port: {
      openOrFind: (input) => Promise.resolve({ number: 1, headSha: input.headSha, url: "https://example/1" }),
      gateState: () => Promise.resolve("success"),
      merge: () => Promise.resolve(""),
      deleteBranch: () => Promise.resolve(),
    },
    repo: {
      pushBranch: () => undefined,
      branchHead: () => "head-sha",
      isAncestor: () => false,
      deleteLocal: () => undefined,
    },
  });
  if (outcome.merged || outcome.kind !== "unmerged") {
    console.error(`the unmerged fixture was not refused: ${JSON.stringify(outcome)}`);
    return 1;
  }
  console.error(`refused: ${outcome.kind}: ${outcome.reason}`);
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
  const planId = argv.find((entry) => !entry.startsWith("--"));
  if (!planId) {
    console.error("usage: bun run scripts/plan-pr.ts <plan-id>");
    return 1;
  }
  const { conductor } = buildConductor({});
  const outcome = await finishPlan({
    db: conductor.db,
    planId,
    now: conductor.clock.now(),
    port: new GitHubPullRequestPort(conductor.workspaceRoot),
    repo: new GitPlanRepo(conductor.workspaceRoot),
    waitMs: 15 * 60_000,
  });
  console.log(JSON.stringify(outcome, null, 2));
  return outcome.merged ? 0 : 1;
}

process.exit(await main(process.argv.slice(2)));
