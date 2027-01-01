import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Arguments } from "#src/app/arguments.ts";
import type { Output } from "#src/app/output.ts";
import { ownVersion } from "#src/app/own-version.ts";
import { projectRoot } from "#src/app/project-root.ts";
import { WORKFLOW_FILE } from "#src/capabilities/enforcement/index.ts";
import { asRecord, ConductorError, parseJson, unknownList } from "#src/shared/core.ts";
import { gitText } from "#src/shared/git.ts";

const HOOK_MARK = "# conductor: written by `conduct connect`";

/**
 * GitHub reads a `pull_request_target` workflow from the default branch. So one
 * file judges every branch there is, also one that was cut before this file
 * existed, and no branch can change how it is judged. That is safe here because
 * the code is only read: it is never checked out, and nothing in it is run.
 */
export function workflowText(defaultBranch: string, commit: string): string {
  return `${HOOK_MARK}
# Judges what the project would hold after the merge, whatever the branch is called.
name: conductor

on:
  pull_request_target:
  merge_group:
  push:
    branches: [${JSON.stringify(defaultBranch)}]

permissions:
  contents: read

concurrency:
  group: conductor-\${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: true

jobs:
  conductor:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: kibrukuture/conductor@${commit}
`;
}

/** GitHub's own limits: without these steps the check is silent, or red with the merge button still open. */
const OWNER_STEPS = `What only the owner of the repository can do, in its settings on GitHub:
1. Make the check "conductor" required, or a pull request can still be merged without it.
   A private repository needs a paid plan for that. Without one the check only shows red.
2. If the repository is public: GitHub does not start this workflow there by itself.
   Under Actions, Policies, add a policy for ${WORKFLOW_FILE}
   that allows the events pull_request_target, merge_group and push.`;

function hookText(command: string): string {
  return `#!/bin/sh
${HOOK_MARK}
# It lies in the folder all branches and working copies of this repository share.
if ! command -v conduct >/dev/null 2>&1; then
  echo "conduct is not installed here, so GitHub is the first to judge this." >&2
  exit 0
fi
exec conduct ${command}
`;
}

/** What is written where. Nothing that is there already and is not Conductor's own is overwritten. */
interface Plan {
  readonly path: string;
  readonly text: string;
  readonly isProgram: boolean;
  readonly purpose: string;
}

/**
 * The folder of git's hooks, shared by every branch and working copy. Conductor
 * starts git with hooks switched off, so the setting is read from the files.
 */
function hooksFolder(root: string): string {
  const setting =
    gitText(root, ["config", "--local", "core.hooksPath"]) ?? gitText(root, ["config", "--global", "core.hooksPath"]);
  if (setting) return resolve(root, setting);
  const shared = gitText(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!shared) throw new ConductorError("invalid_input", `${root} is in no git repository`);
  return join(shared, "hooks");
}

function defaultBranchOf(root: string): string {
  const remote = gitText(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (remote) return remote.replace(/^origin\//, "");
  return ["main", "master"].find((name) => gitText(root, ["rev-parse", "--verify", "--quiet", name])) ?? "main";
}

/** Adds the hook that hands findings to a Claude agent when it ends a turn. What else is in the file stays. */
function agentSettings(root: string): Plan | null {
  const path = join(root, ".claude", "settings.json");
  const settings = existsSync(path) ? asRecord(parseJson(readFileSync(path, "utf8"))) : {};
  if (!settings) throw new ConductorError("conflict", `${path} cannot be read as JSON`);
  const hooks = asRecord(settings["hooks"]) ?? {};
  const withOwn = (name: string, command: string): unknown[] => {
    const known = unknownList(hooks[name]);
    if (JSON.stringify(known).includes(command)) return known;
    return [...known, { hooks: [{ type: "command", command, timeout: 180 }] }];
  };
  const own = {
    SessionStart: withOwn("SessionStart", "conduct hook start"),
    Stop: withOwn("Stop", "conduct hook agent"),
  };
  const isThere = (["SessionStart", "Stop"] as const).every(
    (name) => own[name].length === unknownList(hooks[name]).length,
  );
  if (isThere) return null;
  const text = `${JSON.stringify({ ...settings, hooks: { ...hooks, ...own } }, null, 2)}\n`;
  const purpose =
    "an agent is told where the project stands when it begins, and gets the findings when it ends its turn";
  return { path, text, isProgram: false, purpose };
}

function plansFor(root: string): Plan[] {
  const hooks = hooksFolder(root);
  const agent = agentSettings(root);
  return [
    {
      path: join(hooks, "pre-commit"),
      text: hookText("hook commit"),
      isProgram: true,
      purpose: "judged before each commit, on every branch and working copy",
    },
    {
      path: join(hooks, "pre-push"),
      text: hookText("hook push"),
      isProgram: true,
      purpose: "the commit judged from zero before it leaves this computer",
    },
    {
      path: join(root, WORKFLOW_FILE),
      text: workflowText(defaultBranchOf(root), ownVersion().commit),
      isProgram: false,
      purpose: "GitHub judges every pull request, whatever its branch, and nobody can skip that",
    },
    ...(agent ? [agent] : []),
  ];
}

/**
 * `conduct connect`: plugs Conductor into a repository once, for all its
 * branches. Shows what it would write; `--yes` writes it.
 */
export function runConnectCommand({ places, options }: Arguments, output: Output): number {
  const root = projectRoot(places[0] ?? ".");
  if (!/^[0-9a-f]{40}$/.test(ownVersion().commit)) {
    throw new ConductorError(
      "conflict",
      "this Conductor was made from work that is on no branch, so GitHub could not find it",
    );
  }
  const plans = plansFor(root);
  const foreign = plans.filter(({ path, isProgram }) => {
    return isProgram && existsSync(path) && !readFileSync(path, "utf8").includes(HOOK_MARK);
  });
  for (const { path, purpose } of plans) output.line(`${path.replace(`${root}/`, "")}\n  ${purpose}`);
  if (foreign.length > 0) {
    const names = foreign.map(({ path }) => path).join(", ");
    throw new ConductorError(
      "conflict",
      `there is a hook already: ${names}. Add the line \`conduct hook commit\` or \`conduct hook push\` to it yourself`,
    );
  }
  if (!options.yes) {
    output.line("\nNothing is written yet. The same command with --yes writes these files.");
    return 0;
  }
  for (const { path, text, isProgram } of plans) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    if (isProgram) chmodSync(path, 0o755);
  }
  output.line(`\nConnected. Commit ${WORKFLOW_FILE}.\n\n${OWNER_STEPS}`);
  return 0;
}
