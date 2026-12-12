import { readFileSync } from "node:fs";
import { ensureBackgroundRun } from "#src/app/chat/background-run.ts";
import { openChat } from "#src/app/chat/open-chat.ts";
import { runCheckCommand } from "#src/app/cli/commands-check.ts";
import { handlePlanCommand } from "#src/app/cli/commands-plan.ts";
import { handleRepairCommand } from "#src/app/cli/commands-repair.ts";
import { handleRunCommand } from "#src/app/cli/commands-run.ts";
import { handleSessionCommand } from "#src/app/cli/commands-session.ts";
import { handleStewardCommand } from "#src/app/cli/commands-steward.ts";
import { handleSystemCommand } from "#src/app/cli/commands-system.ts";
import { buildConductor, type CliContext, parseArgs } from "#src/app/cli/setup.ts";
import { updateConductor } from "#src/app/cli/update.ts";
import { ownerSettingsPath } from "#src/app/config-source.ts";
import { ownerTerminal } from "#src/app/live/live-terminal.ts";
import { loadConfig } from "#src/shared/config.ts";
import { ConductorError, flag } from "#src/shared/core.ts";
import { parseEvalCases, runClassifierEval, runProposalEval, scoreOutcomes } from "#src/telemetry/eval.ts";

function isLiveCommand(parsed: ReturnType<typeof parseArgs>, command: string): boolean {
  return (command === "run" || command === "status") && !parsed.flags["json"];
}

export async function runCli(argv: string[], context?: Partial<CliContext>): Promise<number> {
  const parsed = parseArgs(argv);
  const command = parsed.positionalArgs[0];
  const sub = parsed.positionalArgs[1];
  const terminal = ownerTerminal();
  if (!command && !context && terminal && process.stdin.isTTY) {
    const { conductor, config } = buildConductor({ configPath: flag(parsed.flags, "config"), terminal });
    const configPath = conductor.configPath ?? ownerSettingsPath();
    return openChat({ conductor, config, configPath, startWork: () => ensureBackgroundRun(conductor) }, terminal);
  }
  if (!command || command === "help") {
    (context?.out ?? ((t) => process.stdout.write(`${t}\n`)))(
      [
        "conductor                the chat: say what to build, hand over files and pictures, watch it happen",
        'conductor run "<idea>"   plan it, build it, check it and merge it; run again to continue',
        "conductor update         bring Conductor itself to the latest version",
        "conductor status [--json]   the live screen; Ctrl+C closes only the screen",
        "conductor daemon | sessions | attach <session> | detach <session>",
        "conductor check [path] [--ref <commit>] [--json]",
        "conductor classify <request>",
        "conductor plan create|propose|show|priority|delete|approve|cancel|pause|resume",
        "conductor step next|done|block|start",
        "conductor task list|create",
        "conductor approvals | approve <id> | deny <id>",
        "conductor fact publish --subject <text> [--scope node|cohort|tree|global] | list [--scope ...] [--subject ...]",
        "conductor why <step> [--plan <id>] | budget [set --scope day --attempts N --reason <text> [--approval-token T]]",
        "conductor models [set <role> <model...>] | compaction-stats [--days N] | stop | resume | tick | selfcheck [--dry-run] | doctor | mcp",
        "conductor repair <step|plan|finish|daemon> <id> --action <action> --reason <text> | repair --legacy [--dry-run] [--yes]",
        "conductor steward status|run|pause|resume|history|defer <plan> --reason <text>|undefer <plan>",
      ].join("\n"),
    );
    return 0;
  }
  if (command === "update") return updateConductor(context?.out ?? ((text) => process.stdout.write(`${text}\n`)));
  // The Conductor check reads no config and no database.
  if (command === "check") {
    return runCheckCommand(parsed, context?.out ?? ((text: string) => process.stdout.write(`${text}\n`)));
  }
  // Eval runs case files against the classifier or the planner. No database.
  if (command === "eval") {
    const file = parsed.flags["file"];
    if (!file) throw new ConductorError("invalid_input", "pass --file <cases.json>");
    const cases = parseEvalCases(JSON.parse(readFileSync(String(file), "utf8")));
    const outcomes = parsed.flags["kind"] === "proposal" ? runProposalEval(cases) : runClassifierEval(cases);
    const out = context?.out ?? ((text: string) => process.stdout.write(`${text}\n`));
    for (const outcome of outcomes) {
      const detail = outcome.reasons.length ? ` (${outcome.reasons.join("; ")})` : "";
      out(`${outcome.hasPassed ? "PASS" : "FAIL"} ${outcome.name} ${JSON.stringify(outcome.actual)}${detail}`);
    }
    out(`score: ${scoreOutcomes(outcomes)}`);
    return outcomes.every((outcome) => outcome.hasPassed) ? 0 : 1;
  }

  const ctx: CliContext = context?.conductor
    ? {
        conductor: context.conductor,
        config: context.config ?? loadConfig(),
        db: context.db ?? context.conductor.db,
        registry: context.registry,
        metrics: context.metrics,
        terminal: context.terminal,
        out: context.out ?? ((text) => process.stdout.write(`${text}\n`)),
        err: context.err ?? ((text) => process.stderr.write(`${text}\n`)),
      }
    : buildConductor({
        configPath: flag(parsed.flags, "config"),
        dbPath: flag(parsed.flags, "db"),
        database: flag(parsed.flags, "database"),
        terminal: isLiveCommand(parsed, command) ? (terminal ?? undefined) : undefined,
        isQuiet: parsed.flags["quiet"] === true,
      });
  const runCode = await handleRunCommand(ctx, parsed, command);
  if (runCode !== null) return runCode;
  const sessionCode = handleSessionCommand(ctx, parsed, command, sub);
  if (sessionCode !== null) return sessionCode;
  const planCode = await handlePlanCommand(ctx, parsed, command, sub);
  if (planCode !== null) return planCode;
  const repairCode = await handleRepairCommand(ctx, parsed, command);
  if (repairCode !== null) return repairCode;
  const stewardCode = await handleStewardCommand(ctx, parsed, command, sub);
  if (stewardCode !== null) return stewardCode;
  const systemCode = await handleSystemCommand(ctx, parsed, command, sub);
  if (systemCode !== null) return systemCode;
  ctx.err(`unknown command: ${parsed.positionalArgs.join(" ")}`);
  return 2;
}

export async function main(argv: string[]): Promise<void> {
  try {
    const code = await runCli(argv);
    if (code !== 0) process.exitCode = code;
  } catch (error) {
    // A conductor error is a user-facing refusal, not a crash. Print the
    // message without a stack so the CLI surface stays honest.
    if (error instanceof ConductorError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}
