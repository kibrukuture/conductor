import { dirname } from "node:path/posix";
import { z } from "zod";
import { filesToClean, storedAcceptance } from "#src/agent/acceptance.ts";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import {
  CHECK_RULES,
  CHECKER_VERSION,
  type CheckDiagnostic,
  type ConductorCheck,
  countImporters,
  formatDiagnostic,
  isPassingState,
  type ProjectTestRun,
  summarizeVerdict,
  type TestFailure,
} from "#src/capabilities/enforcement/index.ts";
import { readLeftFindings, recordLeftFindings } from "#src/capabilities/plans/application/evidence/old-findings.ts";
import { classifyFinalGateFailure } from "#src/capabilities/plans/application/final-gates.ts";
import { cancelIdea, listRunningSessions } from "#src/capabilities/plans/application/idea/cancel-idea.ts";
import {
  type IdeaTaskHost,
  listUnfinishedIdeas,
  openPlanningSession,
} from "#src/capabilities/plans/application/idea/idea-task.ts";
import { createPlan } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import type { StepInput } from "#src/capabilities/plans/domain/plan.ts";
import { stepRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import { mainBranch, resolveBase } from "#src/capabilities/truth/index.ts";
import { audit, cancelSteps, setTaskStatus, upsertTask } from "#src/engine/domain.ts";
import type { StepRow, TaskRow } from "#src/engine/rows.ts";
import { getPlan, getPlanSteps } from "#src/engine/store.ts";
import { messageOf, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { GIT } from "#src/shared/git.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

/**
 * A project Conductor did not write is cleaned up by Conductor itself, in small
 * plans that each merge, until nothing is left. The owner's orders always go
 * first: a clean-up only starts when no order is open, and one that is under
 * way merges what it has finished as soon as an order comes in.
 */

export interface CleanUpHost extends IdeaTaskHost {
  readonly checkTarget: ConductorCheck;
  readonly testTarget: ProjectTestRun;
}

/** A clean-up is listed like an order, so every screen shows it. */
const KEY_PREFIX = "idea:cleanup:";
const STEPS_PER_PLAN = 6;
const FILES_PER_STEP = 5;
const FINDINGS_PER_STEP = 25;
/** An agent that failed this often will not manage; the file waits until everything else is clean. */
const ATTEMPT_LIMIT = 8;
/** A survey that came to nothing (a registry that is down, a session that did not open) is not repeated at once. */
const RETRY_MS = 10 * 60_000;
const OUTPUT_CHARS = 4000;
const CODE_FILE = /\.[cm]?[jt]sx?$/;
const TESTS_PASS: AcceptanceCriterion = { kind: "command", command: "bun test" };
const SETUP_KEY = "clean-0";
const REPAIR_KEY = /^final-repair-(\d+)$/;

const KEEP_BEHAVIOUR =
  "Change how the code is written, never what it does: what it returns, prints, stores and sends stays the same. Where the code you change has no test, first write a test that records what it does today, then change it. Other files may be changed where the work needs it.";

interface FileFindings {
  readonly file: string;
  readonly diagnostics: readonly CheckDiagnostic[];
}

function isCleanUp(task: TaskRow): boolean {
  return task.dedupe_key.startsWith(KEY_PREFIX);
}

/**
 * Moves the clean-up one step on. `canStart` is false for a run that was asked
 * for one order only. Returns whether anything changed.
 */
export async function advanceCleanUp(
  host: CleanUpHost,
  { canStart }: { readonly canStart: boolean },
): Promise<boolean> {
  if (host.isKilled?.() ?? false) return false;
  const openTasks = listUnfinishedIdeas(host);
  const hasOrder = openTasks.some((task) => !isCleanUp(task));
  const cleanUps = openTasks.filter(isCleanUp);
  if (cleanUps.length > 0) {
    let hasChanged = false;
    for (const task of cleanUps) if (await limitCleanUp(host, task, hasOrder)) hasChanged = true;
    return hasChanged;
  }
  return canStart && !hasOrder ? startCleanUp(host) : false;
}

/** Ends what must not go on: work that waits behind an order, and steps nobody manages. */
async function limitCleanUp(host: CleanUpHost, task: TaskRow, hasOrder: boolean): Promise<boolean> {
  const plan = task.plan_id ? getPlan(host.db, task.plan_id) : null;
  if (!plan) return false;
  const steps = getPlanSteps(host.db, plan.id);
  const openSteps = steps.filter((step) => step.status !== "done" && step.status !== "cancelled");
  const isRepairing = openSteps.some((step) => REPAIR_KEY.test(step.key));
  const isStuck = (step: StepRow) => step.attempt_count >= ATTEMPT_LIMIT;
  if (hasOrder) {
    const hasFinishedStep = steps.some((step) => step.status === "done");
    if (hasFinishedStep && openSteps.length === 0) return false;
    if (!hasFinishedStep || isRepairing) {
      // The same commit may be cleaned again once the order is done.
      host.db.query("UPDATE tasks SET dedupe_key = ? WHERE id = ?").run(`idea:cleanup-stopped:${task.id}`, task.id);
      await cancelIdea(host, task.id, { actor: "system", reason: "an order of the owner goes first" });
      return true;
    }
    await endSteps(host, openSteps, "an order of the owner goes first");
    return true;
  }
  const stuckSteps = openSteps.filter(isStuck);
  if (stuckSteps.length === 0) return false;
  // Without its setup, or with a final check nobody can pass, the plan cannot merge.
  if (stuckSteps.some((step) => step.key === SETUP_KEY || REPAIR_KEY.test(step.key))) {
    await cancelIdea(host, task.id, { actor: "system", reason: "no agent managed this clean-up" });
    return true;
  }
  await endSteps(host, stuckSteps, `not clean after ${ATTEMPT_LIMIT} attempts`);
  return true;
}

async function endSteps(host: CleanUpHost, steps: readonly StepRow[], reason: string): Promise<void> {
  const sessions = listRunningSessions(
    host.db,
    steps.map((step) => step.id),
  );
  cancelSteps(host.db, steps, host.now(), reason);
  for (const session of sessions) {
    // An agent that is gone already is as good as stopped, and a real failure is seen by the reaper.
    await host.runtime.interrupt(session).catch((error: unknown) => {
      host.logger.warn("an agent could not be stopped", { error: messageOf(error) });
    });
  }
}

function treeOf(root: string, commit: string): string {
  return Bun.spawnSync([...GIT, "-C", root, "rev-parse", `${commit}^{tree}`], { stdout: "pipe", stderr: "ignore" })
    .stdout.toString()
    .trim();
}

/** Why this moment is no good for a clean-up. It is tried again later. */
function delayCleanUp(host: CleanUpHost, root: string, reason: string): false {
  audit(host.db, host.now(), "system", "cleanup.delayed", "workspace", root, undefined, {
    reason: reason.slice(0, 500),
  });
  host.logger.warn("the clean-up of old code waits", { reason: reason.slice(0, 500) });
  return false;
}

function wasDelayedLately(host: CleanUpHost, root: string): boolean {
  const delay = checkedRow(
    z.object({ at: z.number().nullable() }),
    host.db.query("SELECT MAX(at) AS at FROM audit_log WHERE action = 'cleanup.delayed' AND entity_id = ?").get(root),
  );
  return typeof delay?.at === "number" && host.now() - delay.at < RETRY_MS;
}

/** The files no agent managed to clean, in this or an earlier clean-up. */
function readStuckFiles(host: CleanUpHost): ReadonlySet<string> {
  const steps = checkedRows(
    stepRowSchema,
    host.db.query("SELECT * FROM steps WHERE status = 'cancelled' AND attempt_count >= ?").all(ATTEMPT_LIMIT),
  );
  return new Set(steps.flatMap((step) => filesToClean(storedAcceptance(step.acceptance_json)) ?? []));
}

/**
 * Looks at the main branch and plans its next clean-up. A commit is planned
 * once: when a clean-up changed nothing, doing it again would change nothing.
 */
async function startCleanUp(host: CleanUpHost): Promise<boolean> {
  const root = host.workspaceRoot;
  if (!root || wasDelayedLately(host, root)) return false;
  const commit = resolveBase(root, mainBranch(root));
  if (!commit) return false;
  const tree = treeOf(root, commit);
  const left = readLeftFindings(host.db, root);
  if (left?.count === 0 && left.tree === tree && left.checker === CHECKER_VERSION) return false;
  const taskKey = `${KEY_PREFIX}${tree}`;
  if (host.db.query("SELECT id FROM tasks WHERE dedupe_key = ?").get(taskKey)) return false;

  const verdict = host.checkTarget(root, { ref: commit });
  if (verdict.state === "error") return delayCleanUp(host, root, summarizeVerdict(verdict));
  const hasCode = !verdict.diagnostics.some((entry) => entry.ruleId === CHECK_RULES.noSourceFiles.id);
  const testFailure = hasCode ? await host.testTarget(root, commit) : null;
  const record = (count: number) =>
    recordLeftFindings(host.db, host.now(), root, { tree, checker: CHECKER_VERSION, count });
  if (!hasCode || (isPassingState(verdict.state) && !testFailure)) {
    record(0);
    return false;
  }
  const prepared = isPassingState(verdict.state) ? verdict : host.checkTarget(root, { ref: commit, isPrepared: true });
  if (prepared.state === "error") return delayCleanUp(host, root, summarizeVerdict(prepared));
  const installProblem = prepared.diagnostics.find((entry) => entry.ruleId === CHECK_RULES.packagesMissing.id);
  if (installProblem && classifyFinalGateFailure("", installProblem.message) === "transient") {
    return delayCleanUp(host, root, installProblem.message);
  }
  record(Math.max(prepared.diagnostics.length, 1));

  const { steps, fileCount } = planSteps({
    diagnostics: prepared.diagnostics,
    importerCounts: countImporters(root, commit, [...new Set(prepared.diagnostics.map((entry) => entry.file))]),
    stuckFiles: readStuckFiles(host),
    testFailure,
    isSetupNew: prepared.diagnostics.length !== verdict.diagnostics.length,
  });
  const title = `Clean up old code: ${countOf(prepared.diagnostics.length, "finding")} in ${countOf(fileCount, "file")} left`;
  let sessionId: string;
  try {
    sessionId = await openPlanningSession(host, title);
  } catch (error) {
    return delayCleanUp(host, root, String(error));
  }
  const goal = "The project's own old code follows Conductor's rules, and does exactly what it did before.";
  const plan = createPlan(host, { sessionId, title, goal, steps, author: "system" });
  tx(host.db, () => {
    const { task } = upsertTask(host.db, {
      source: "manual",
      sourceId: ulid(host.now()),
      title,
      body: goal,
      dedupeKey: taskKey,
      now: host.now(),
    });
    setTaskStatus(host.db, task.id, "planned", host.now(), plan.id);
    audit(host.db, host.now(), "system", "cleanup.planned", "task", task.id, undefined, { planId: plan.id, tree });
  });
  return true;
}

function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

interface CleanUpSurvey {
  readonly diagnostics: readonly CheckDiagnostic[];
  readonly importerCounts: ReadonlyMap<string, number>;
  readonly stuckFiles: ReadonlySet<string>;
  readonly testFailure: TestFailure | null;
  /** Conductor's own settings and import paths are not in the project yet. */
  readonly isSetupNew: boolean;
}

/** Small steps, the files most others import first, because their types reach the furthest. */
export function planSteps(survey: CleanUpSurvey): { readonly steps: StepInput[]; readonly fileCount: number } {
  const byFile = new Map<string, CheckDiagnostic[]>();
  for (const diagnostic of survey.diagnostics) {
    byFile.set(diagnostic.file, [...(byFile.get(diagnostic.file) ?? []), diagnostic]);
  }
  const files = [...byFile].map(([file, diagnostics]) => ({ file, diagnostics }));
  const sourceFiles = files
    .filter(({ file }) => CODE_FILE.test(file))
    .sort(
      (a, b) =>
        Number(survey.stuckFiles.has(a.file)) - Number(survey.stuckFiles.has(b.file)) ||
        (survey.importerCounts.get(b.file) ?? 0) - (survey.importerCounts.get(a.file) ?? 0) ||
        a.file.localeCompare(b.file),
    );
  const projectFindings = files.filter(({ file }) => !CODE_FILE.test(file)).flatMap(({ diagnostics }) => diagnostics);
  const needsSetup = survey.testFailure !== null || survey.isSetupNew || projectFindings.length > 0;
  const setupSteps = needsSetup ? [setupStep(survey.testFailure, projectFindings)] : [];
  const cleanSteps = groupFiles(sourceFiles)
    .slice(0, STEPS_PER_PLAN)
    .map((group, index) => cleanStep(group, `clean-${index + 1}`, needsSetup ? [SETUP_KEY] : []));
  return { steps: [...setupSteps, ...cleanSteps], fileCount: files.length };
}

/** Files of one folder go together, as long as the step stays small. */
function groupFiles(files: readonly FileFindings[]): FileFindings[][] {
  const groups: FileFindings[][] = [];
  const waitingFiles = [...files];
  for (let first = waitingFiles.shift(); first; first = waitingFiles.shift()) {
    const group = [first];
    let findingCount = first.diagnostics.length;
    const folder = dirname(first.file);
    for (const candidate of waitingFiles.filter(({ file }) => dirname(file) === folder)) {
      if (group.length >= FILES_PER_STEP) break;
      if (findingCount + candidate.diagnostics.length > FINDINGS_PER_STEP) continue;
      group.push(candidate);
      findingCount += candidate.diagnostics.length;
      waitingFiles.splice(waitingFiles.indexOf(candidate), 1);
    }
    groups.push(group);
  }
  return groups;
}

function describeFindings(diagnostics: readonly CheckDiagnostic[]): string {
  const text = diagnostics.map(formatDiagnostic).join("\n");
  return text.length > OUTPUT_CHARS ? `${text.slice(0, OUTPUT_CHARS)}\n(and more of the same kind)` : text;
}

function cleanStep(group: readonly FileFindings[], key: string, dependsOn: string[]): StepInput {
  const names = group.map(({ file }) => file);
  const diagnostics = group.flatMap((entry) => entry.diagnostics);
  const title =
    names.length === 1 ? (names[0] ?? "") : `${countOf(names.length, "file")} in ${dirname(names[0] ?? "")}`;
  return {
    key,
    title: `Clean up ${title}`,
    description: [
      `These files are old code of this project. Clean them up until Conductor's check finds nothing in them: ${names.join(", ")}.`,
      KEEP_BEHAVIOUR,
      "A JavaScript file becomes a TypeScript file.",
      "",
      "What the check finds now:",
      describeFindings(diagnostics),
    ].join("\n"),
    acceptance: [TESTS_PASS, { kind: "clean", files: names }],
    dependsOn,
  };
}

function setupStep(testFailure: TestFailure | null, findings: readonly CheckDiagnostic[]): StepInput {
  const testOrders = !testFailure
    ? ["The tests passed before. If one fails now, repair the cause."]
    : testFailure.ruleId === CHECK_RULES.noTests.id
      ? [
          "`bun test` runs no test in this project. If it has tests for another tool, make them run with `bun test`, every one of them. If it has none, write the first ones: what its most used functions do today.",
        ]
      : [
          "Some tests fail already. Find out for each whether the test or the code is wrong, and repair that. Never delete or empty a test.",
          "",
          testFailure.message.slice(-OUTPUT_CHARS),
        ];
  return {
    key: SETUP_KEY,
    title: "Make the old project run under Conductor's setup",
    description: [
      "Conductor has just written its compiler settings and import paths into this project (`#src/...` with the full file name) and laid out every source file. Make sure the program still works.",
      KEEP_BEHAVIOUR,
      ...testOrders,
      ...(findings.length > 0
        ? ["", "The check also finds this in the project itself:", describeFindings(findings)]
        : []),
    ].join("\n"),
    acceptance: [TESTS_PASS, { kind: "clean", files: [...new Set(findings.map(({ file }) => file))] }],
  };
}
