import { type CliContext, type parseArgs, print } from "#src/app/cli/setup.ts";
import { repairLegacyUnverified } from "#src/capabilities/truth/index.ts";

/** conductor repair --legacy [--dry-run] [--yes]. Dry run is the default. */
export function handleRepairCommand(
  ctx: CliContext,
  parsed: ReturnType<typeof parseArgs>,
  command: string | undefined,
): number | null {
  if (command !== "repair") return null;
  if (parsed.flags["legacy"] !== true) {
    ctx.err("usage: conductor repair --legacy [--dry-run] [--yes]");
    return 1;
  }
  const report = repairLegacyUnverified(ctx.db, {
    apply: parsed.flags["yes"] === true && parsed.flags["dry-run"] !== true,
    now: ctx.conductor.clock.now(),
  });
  print(report, ctx.out);
  return 0;
}
