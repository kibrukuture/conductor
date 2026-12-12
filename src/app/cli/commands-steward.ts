import { type CliContext, type parseArgs, print } from "#src/app/cli/setup.ts";
import {
  advanceStewardState,
  deferStewardPlan,
  listStewardDecisions,
  setStewardPaused,
  stewardStatus,
  undeferStewardPlan,
} from "#src/capabilities/steward/index.ts";
import { ConductorError, flag, row as rowOf } from "#src/shared/core.ts";
import { checkedRow, idRowSchema } from "#src/shared/schema.ts";

function workspaceIdOf(ctx: CliContext): string {
  const workspace = checkedRow(
    idRowSchema,
    ctx.db.query("SELECT id FROM workspaces WHERE root_path = ?").get(ctx.conductor.workspaceRoot),
  );
  if (!workspace) throw new ConductorError("not_found", "workspace is not registered");
  return workspace.id;
}

export async function handleStewardCommand(
  ctx: CliContext,
  parsed: ReturnType<typeof parseArgs>,
  command: string,
  sub: string | undefined,
): Promise<number | null> {
  if (command !== "steward") return null;
  const workspaceId = workspaceIdOf(ctx);
  const now = ctx.conductor.now;

  switch (sub) {
    case "status":
      print(stewardStatus(ctx.db, workspaceId, now), ctx.out);
      return 0;
    case "run": {
      const advanced = await advanceStewardState(ctx.conductor);
      const decision = listStewardDecisions(ctx.db, workspaceId, 1)[0] ?? null;
      print({ advanced, decision }, ctx.out);
      return 0;
    }
    case "pause":
      setStewardPaused(ctx.db, workspaceId, true, now);
      print(stewardStatus(ctx.db, workspaceId, now), ctx.out);
      return 0;
    case "resume":
      setStewardPaused(ctx.db, workspaceId, false, now);
      print(stewardStatus(ctx.db, workspaceId, now), ctx.out);
      return 0;
    case "history":
      print(listStewardDecisions(ctx.db, workspaceId, 50), ctx.out);
      return 0;
    case "defer": {
      const planId = parsed.positionalArgs[2];
      if (!planId) throw new ConductorError("invalid_input", "pass a plan id to defer");
      const reason = flag(parsed.flags, "reason");
      if (!reason) throw new ConductorError("invalid_input", "pass --reason <text> to defer");
      print(deferStewardPlan(ctx.db, workspaceId, planId, "cli", reason, now), ctx.out);
      return 0;
    }
    case "undefer": {
      const planId = parsed.positionalArgs[2];
      if (!planId) throw new ConductorError("invalid_input", "pass a plan id to undefer");
      print({ planId, undeferred: undeferStewardPlan(ctx.db, workspaceId, planId) }, ctx.out);
      return 0;
    }
    default:
      ctx.err(`unknown steward subcommand: ${sub ?? "(none)"}`);
      return 1;
  }
}
