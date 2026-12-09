import { type CliContext, type parseArgs, print } from "#src/app/cli/setup.ts";
import { isRepairAction, isRepairEntity, repair } from "#src/capabilities/repairs/index.ts";
import { repairLegacyUnverified } from "#src/capabilities/truth/index.ts";

const USAGE = "usage: conductor repair <step|plan|finish|daemon> <id> --action <action> --reason <text>";

/**
 * conductor repair --legacy [--dry-run] [--yes]
 * conductor repair <step|plan|finish|daemon> <id> --action <action> --reason <text>
 */
export function handleRepairCommand(
  ctx: CliContext,
  parsed: ReturnType<typeof parseArgs>,
  command: string | undefined,
): number | null {
  if (command !== "repair") return null;
  if (parsed.flags["legacy"] === true) {
    const report = repairLegacyUnverified(ctx.db, {
      apply: parsed.flags["yes"] === true && parsed.flags["dry-run"] !== true,
      now: ctx.conductor.clock.now(),
    });
    print(report, ctx.out);
    return 0;
  }
  const sub = parsed.positionalArgs[1];
  if (!isRepairEntity(sub)) {
    ctx.err(USAGE);
    return 1;
  }
  const entityId = parsed.positionalArgs[2];
  if (!entityId) {
    ctx.err("a repair needs an entity id");
    return 1;
  }
  const action = typeof parsed.flags["action"] === "string" ? parsed.flags["action"] : "";
  if (!isRepairAction(action)) {
    ctx.err(
      "a repair needs --action <rebind|retry-verify|complete|unblock|retry-final|reopen|abandon|retry|adopt-merge|reload|drain>",
    );
    return 1;
  }
  const reason = typeof parsed.flags["reason"] === "string" ? parsed.flags["reason"] : "";
  const outcome = repair(
    { db: ctx.db, now: ctx.conductor.clock.now() },
    { entity: sub, entityId, action, actor: "cli", reason },
  );
  print(outcome, ctx.out);
  return 0;
}
