import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { backgroundRunStarter } from "#src/app/chat/background-run.ts";
import type { ChatHost } from "#src/app/chat/chat-terminal.ts";
import { copyText } from "#src/app/chat/clipboard-text.ts";
import { openChat } from "#src/app/chat/open-chat.ts";
import { runCheckCommand } from "#src/app/cli/commands-check.ts";
import { handlePlanCommand } from "#src/app/cli/commands-plan.ts";
import { handleRepairCommand } from "#src/app/cli/commands-repair.ts";
import { handleRunCommand } from "#src/app/cli/commands-run.ts";
import { handleSessionCommand } from "#src/app/cli/commands-session.ts";
import { handleStewardCommand } from "#src/app/cli/commands-steward.ts";
import { handleSystemCommand } from "#src/app/cli/commands-system.ts";
import { helpText } from "#src/app/cli/help-text.ts";
import { handleKeyCommand } from "#src/app/cli/key-command.ts";
import { buildConductor, type CliContext, parseArgs } from "#src/app/cli/setup.ts";
import { handleToolsCommand } from "#src/app/cli/tools-command.ts";
import { updateConductor } from "#src/app/cli/update.ts";
import { ownerSettingsPath } from "#src/app/config-source.ts";
import { ownerTerminal, type TerminalOutput } from "#src/app/live/live-terminal.ts";
import { ownerToolbox } from "#src/app/owner-tools.ts";
import type { Toolbox } from "#src/runtime/toolbox/toolbox.ts";
import { loadConfig } from "#src/shared/config.ts";
import { ConductorError, flag } from "#src/shared/core.ts";
import { parseEvalCases, runClassifierEval, runProposalEval, scoreOutcomes } from "#src/telemetry/eval.ts";

function isLiveCommand(parsed: ReturnType<typeof parseArgs>, command: string): boolean {
  return (command === "run" || command === "status") && !parsed.flags["json"];
}

/** Says where the work happens when that is not the folder the chat was opened in. */
function openingText(cwd: string, workspaceRoot: string): string | undefined {
  if (realpathSync(cwd) === realpathSync(workspaceRoot)) return undefined;
  return `Working in ${workspaceRoot.replace(homedir(), "~")}`;
}

/** The chat in one project. It can open the next one itself, when the owner names another place. */
function chatHost(
  terminal: TerminalOutput,
  place: { readonly configPath?: string | undefined; readonly projectPath?: string },
  toolbox: Toolbox = ownerToolbox(),
): ChatHost {
  const { conductor, config } = buildConductor({ ...place, terminal });
  return {
    conductor,
    config,
    configPath: conductor.configPath ?? ownerSettingsPath(),
    startWork: backgroundRunStarter(conductor),
    copyText: (text) => copyText(text, terminal),
    toolbox,
    openProject: (projectPath) => chatHost(terminal, { projectPath }, toolbox),
  };
}

export async function runCli(argv: string[], context?: Partial<CliContext>): Promise<number> {
  const parsed = parseArgs(argv);
  const command = parsed.positionalArgs[0];
  const sub = parsed.positionalArgs[1];
  const terminal = ownerTerminal();
  const chatTerminal = process.stdin.isTTY ? terminal : null;
  if (command === "help" || parsed.flags["help"] || argv.includes("-h") || (!command && (context || !chatTerminal))) {
    (context?.out ?? ((text) => process.stdout.write(`${text}\n`)))(helpText());
    return 0;
  }
  if (!command && chatTerminal) {
    const host = chatHost(chatTerminal, { configPath: flag(parsed.flags, "config") });
    return openChat({ ...host, openingText: openingText(process.cwd(), host.conductor.workspaceRoot) }, chatTerminal);
  }
  // Without a command there was nothing to open the chat on, and the help was shown.
  if (!command) return 0;
  if (command === "update") return updateConductor(context?.out ?? ((text) => process.stdout.write(`${text}\n`)));
  if (command === "key") {
    const out = context?.out ?? ((text: string) => process.stdout.write(`${text}\n`));
    return handleKeyCommand(parsed.flags["remove"] === true, out);
  }
  if (command === "tools") {
    return handleToolsCommand(argv.slice(1), context?.out ?? ((text: string) => process.stdout.write(`${text}\n`)));
  }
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
