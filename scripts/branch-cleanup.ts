import { buildConductor } from "#src/app/cli/setup.ts";
import { cleanupBranch } from "#src/capabilities/plans/index.ts";

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

const argv = process.argv.slice(2);
const branch = flag(argv, "--branch");
if (!branch) {
  console.error("usage: bun run scripts/branch-cleanup.ts --branch <name> [--plan <id>] [--tag <tag>]");
  process.exit(1);
}
const { conductor } = buildConductor({});
const outcome = cleanupBranch({
  db: conductor.db,
  root: conductor.workspaceRoot,
  branch,
  planId: flag(argv, "--plan") ?? null,
  tag: flag(argv, "--tag") ?? null,
  baseRef: flag(argv, "--base") ?? "master",
  remote: flag(argv, "--remote") ?? "origin",
  now: conductor.clock.now(),
});
console.log(JSON.stringify(outcome, null, 2));
process.exit(outcome.deleted ? 0 : 1);
