import { z } from "zod";
import { recordTurn } from "#src/app/agent-turn.ts";
import type { Arguments } from "#src/app/arguments.ts";
import { sharedMemory } from "#src/app/check-command.ts";
import { readLiveFindings } from "#src/app/live-state.ts";
import { standingOf, standingText } from "#src/app/next-command.ts";
import type { Output } from "#src/app/output.ts";
import { projectRoot } from "#src/app/project-root.ts";
import { commitProofFindings, workProofFindings } from "#src/app/proof-findings.ts";
import {
  type CheckDiagnostic,
  formatFindings,
  formatVerdict,
  isPassingState,
  proveTests,
  runConductorCheck,
  workCommit,
} from "#src/capabilities/enforcement/index.ts";
import { lacksJob } from "#src/capabilities/proofs/index.ts";
import { ConductorError, messageOf, parseJson } from "#src/shared/core.ts";
import { gitText } from "#src/shared/git.ts";

/** An agent mends a handful at a time; a wall of findings is read by nobody. */
const SHOWN_FINDINGS = 25;
/** How an agent's program is told that the turn is not over. */
const GO_ON_EXIT_CODE = 2;
/** Said after a commit went through. It holds nobody up. */
const NO_JOB =
  'Committed. This branch says of no bundle what was agreed, so whoever goes on can\'t know it: `conduct job "<bundle, what comes next, what must not happen>"`.';
const NO_COMMIT = /^0+$/;
/** So many of its new lines are broken on purpose, in no more than this time. */
const PROVEN_LINES = 24;
const PROOF_BUDGET_MS = 45_000;

/** What Claude Code hands to a hook when a turn ends. */
const agentEventSchema = z.object({
  cwd: z.string(),
  session_id: z.string().default("unknown"),
  stop_hook_active: z.boolean().default(false),
});

/** What is wrong in the folder now: from the watcher when one runs, or judged here. */
function workFindings(root: string): readonly CheckDiagnostic[] {
  const live = readLiveFindings(root);
  if (live) return live;
  const memory = sharedMemory();
  const verdict = runConductorCheck(root, { isWork: true, memory });
  memory?.close();
  return verdict.diagnostics;
}

/**
 * Tests an AI model writes often only look like tests. So the lines it just wrote
 * are broken on purpose, and whatever no test notices goes back to it.
 */
async function blindTests(root: string, output: Output): Promise<readonly CheckDiagnostic[]> {
  try {
    const proof = await proveTests(root, {
      ref: workCommit(root),
      base: "HEAD",
      limit: PROVEN_LINES,
      budgetMs: PROOF_BUDGET_MS,
    });
    return proof.findings;
  } catch (error) {
    // Tests that need more than the closed box gives them say nothing about the lines.
    output.note(`The tests could not be tried: ${messageOf(error)}`);
    return [];
  }
}

function changedFiles(root: string): ReadonlySet<string> {
  const tracked = gitText(root, ["diff", "--name-only", "--no-renames", "HEAD"]) ?? "";
  const added = gitText(root, ["ls-files", "--others", "--exclude-standard"]) ?? "";
  return new Set(`${tracked}\n${added}`.split("\n").filter(Boolean));
}

/** Runs when an agent wants to end its turn. Findings go back to it, and it goes on until they are gone. */
async function agentHook(output: Output): Promise<number> {
  const event = agentEventSchema.parse(parseJson(await Bun.stdin.text()));
  const root = projectRoot(event.cwd);
  const changed = changedFiles(root);
  if (changed.size === 0) return 0;
  const inWork = [...workFindings(root), ...(await workProofFindings(root))];
  const findings = inWork.length > 0 ? inWork : await blindTests(root, output);
  if (findings.length === 0) return 0;
  const turn = recordTurn({ id: event.session_id, isAgain: event.stop_hook_active }, findings);
  if (turn.isStuck) {
    output.note(
      `Conductor let it stop with ${findings.length} findings left: it was sent back and mended none of them.`,
    );
    return 0;
  }
  // Its own files first: that is where it knows what it meant.
  const sorted = findings.toSorted((a, b) => Number(changed.has(b.file)) - Number(changed.has(a.file)));
  const restCount = findings.length - SHOWN_FINDINGS;
  output.note(
    [
      `Conductor found ${findings.length} ${findings.length === 1 ? "thing" : "things"} in the code as it is now${turn.mendedCount > 0 ? `; ${turn.mendedCount} from before are mended` : ""}. Mend each one at its cause, then finish. No comment or setting switches a rule off, and code that only hides a finding is found as well.`,
      formatFindings(sorted.slice(0, SHOWN_FINDINGS)),
      ...(restCount > 0 ? [`and ${restCount} more: \`conduct check --work\` lists them all.`] : []),
    ].join("\n\n"),
  );
  return GO_ON_EXIT_CODE;
}

/** Runs when an agent begins: what it is told first is where the project stands, and not what somebody wrote about it. */
async function startHook(output: Output): Promise<number> {
  const event = agentEventSchema.parse(parseJson(await Bun.stdin.text()));
  output.line(standingText(await standingOf(projectRoot(event.cwd))));
  return 0;
}

async function commitHook(output: Output): Promise<number> {
  const root = projectRoot(".");
  const findings = [...workFindings(root), ...(await workProofFindings(root))];
  if (findings.length === 0) {
    if (lacksJob(root)) output.note(NO_JOB);
    return 0;
  }
  output.note(`Not committed: ${findings.length} findings.\n${formatFindings(findings)}`);
  return 1;
}

/** Git names each commit that leaves: `<local ref> <local commit> <remote ref> <remote commit>`. */
async function pushHook(output: Output): Promise<number> {
  const root = projectRoot(".");
  const lines = (await Bun.stdin.text()).split("\n").filter(Boolean);
  const commits = new Set(
    lines.flatMap((line) => line.split(" ")[1] ?? []).filter((commit) => !NO_COMMIT.test(commit)),
  );
  for (const commit of commits) {
    // A tag may name something that is no commit of the project.
    const ref = gitText(root, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]);
    if (!ref) continue;
    const verdict = runConductorCheck(root, { ref });
    const unproven = isPassingState(verdict.state) ? await commitProofFindings(root, ref, null, true) : [];
    if (isPassingState(verdict.state) && unproven.length === 0) continue;
    output.note(`Not pushed.\n${unproven.length > 0 ? formatFindings(unproven) : formatVerdict(verdict)}`);
    return 1;
  }
  return 0;
}

/** `conduct hook <start|agent|commit|push>`: called by the programs that `conduct connect` told about it. */
export async function runHookCommand({ places }: Arguments, output: Output): Promise<number> {
  switch (places[0]) {
    case "start":
      return startHook(output);
    case "agent":
      return agentHook(output);
    case "commit":
      return commitHook(output);
    case "push":
      return pushHook(output);
    default:
      throw new ConductorError("invalid_input", "a hook is one of: start, agent, commit, push");
  }
}
