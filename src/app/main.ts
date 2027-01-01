import { type Arguments, readArguments } from "#src/app/arguments.ts";
import { runCheckCommand } from "#src/app/check-command.ts";
import { runConnectCommand } from "#src/app/connect-command.ts";
import { HELP_TEXT } from "#src/app/help-text.ts";
import { runHookCommand } from "#src/app/hook-command.ts";
import { runJobCommand } from "#src/app/job-command.ts";
import { runLearnCommand } from "#src/app/learn-command.ts";
import { runNextCommand } from "#src/app/next-command.ts";
import { type Output, TERMINAL_OUTPUT } from "#src/app/output.ts";
import { ownVersion } from "#src/app/own-version.ts";
import { projectRoot } from "#src/app/project-root.ts";
import { runProveCommand } from "#src/app/prove-command.ts";
import { runSealCommand } from "#src/app/seal-command.ts";
import { runWatchCommand } from "#src/app/watch-command.ts";
import { prepareProject, renderCodeRules } from "#src/capabilities/enforcement/index.ts";
import { renderProofRules } from "#src/capabilities/proofs/index.ts";
import { ConductorError } from "#src/shared/core.ts";

type Command = (typed: Arguments, output: Output) => number | Promise<number>;

const COMMANDS: Readonly<Record<string, Command>> = {
  check: runCheckCommand,
  watch: runWatchCommand,
  connect: runConnectCommand,
  hook: runHookCommand,
  prove: runProveCommand,
  learn: runLearnCommand,
  next: runNextCommand,
  job: runJobCommand,
  seal: runSealCommand,
  fix: ({ places }, output) => {
    const root = projectRoot(places[0] ?? ".");
    prepareProject(root, "all");
    output.line("Settings, import paths and layout are as Conductor asks for. `git diff` shows what changed.");
    return 0;
  },
  rules: (_typed, output) => {
    output.line(renderCodeRules());
    output.line(renderProofRules());
    return 0;
  },
  version: (_typed, output) => {
    const { commit, rules } = ownVersion();
    output.line(`conductor ${commit.slice(0, 12)} (${rules})`);
    return 0;
  },
  help: (_typed, output) => {
    output.line(HELP_TEXT);
    return 0;
  },
};

/** Runs one command. Exit 0 is good, 1 is what was found, 2 is a question that made no sense. */
export async function main(argv: readonly string[], output: Output = TERMINAL_OUTPUT): Promise<number> {
  try {
    const typed = readArguments(argv);
    const command = typed.options.help ? COMMANDS["help"] : COMMANDS[typed.command];
    if (command) return await command(typed, output);
    output.note(`there is no \`conduct ${typed.command}\`; \`conduct help\` lists everything`);
    return 2;
  } catch (error) {
    // A refusal is said in one line. Anything else is a mistake of Conductor's, and its place matters.
    if (!(error instanceof ConductorError)) throw error;
    output.note(error.message);
    return 2;
  }
}
