import type { CliContext, parseArgs } from "#src/app/cli/setup.ts";
import { Daemon } from "#src/app/daemon.ts";
import {
  getPlan,
  getPlanSteps,
  listUnfinishedIdeas,
  readIdeaError,
  submitIdea,
} from "#src/capabilities/plans/index.ts";
import { ensureProjectRepository } from "#src/capabilities/truth/index.ts";
import { getTask } from "#src/engine/domain.ts";
import { ConductorError } from "#src/shared/core.ts";
import { acquireDaemonLock } from "#src/telemetry/selfcheck.ts";

/**
 * `conductor run "<idea>"`: from one sentence to merged work. It prepares the
 * repository, stores the idea, and drives it to the end. Interrupted, the same
 * command continues; without an idea it continues whatever is unfinished.
 */
export async function handleRunCommand(
  ctx: CliContext,
  parsed: ReturnType<typeof parseArgs>,
  command: string,
): Promise<number | null> {
  if (command !== "run") return null;
  const { conductor } = ctx;
  const ideaText = parsed.positionalArgs.slice(1).join(" ").trim();
  if (!ideaText && listUnfinishedIdeas(conductor).length === 0) {
    throw new ConductorError("invalid_input", 'nothing is unfinished here; pass an idea: conductor run "<idea>"');
  }
  const repository = await ensureProjectRepository(conductor.workspaceRoot);
  if (repository.isCreated) ctx.out("This folder had no commit yet, so I made the first one.");
  const savedCount = repository.savedPaths.length;
  if (savedCount > 0)
    ctx.out(`Saved your ${savedCount} uncommitted ${savedCount === 1 ? "file" : "files"} in git first.`);
  if (repository.isApart)
    ctx.out("They conflict with the version on GitHub, so this work starts from GitHub's version.");
  if (repository.unsavedReason) ctx.out(`Left your uncommitted changes alone: ${repository.unsavedReason}.`);
  if (repository.secretPaths.length > 0) {
    ctx.out(`Left out of it, because they look like they hold a secret: ${repository.secretPaths.join(", ")}`);
  }
  const taskIdList = ideaText
    ? [submitIdea(conductor, ideaText).id]
    : listUnfinishedIdeas(conductor).map((task) => task.id);

  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await followIdeas(ctx, taskIdList, stop.signal);
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

/** Drives, or watches another daemon drive, until every idea has ended. */
async function followIdeas(ctx: CliContext, taskIdList: readonly string[], signal: AbortSignal): Promise<number> {
  const { conductor } = ctx;
  const { tickMs } = ctx.config.daemon;
  const daemon = new Daemon(conductor, tickMs);
  const shownLines = new Map<string, string>();
  const printLine = (key: string, line: string) => {
    if (shownLines.get(key) === line) return;
    shownLines.set(key, line);
    ctx.out(line);
  };
  let lock: ReturnType<typeof acquireDaemonLock> | null = null;
  try {
    for (;;) {
      if (signal.aborted) {
        ctx.out("Stopped. Run `conductor run` here to continue.");
        return 130;
      }
      if (!lock) {
        // Another daemon may be driving this project. If it dies, this one takes over.
        lock = takeLock(conductor.workspaceRoot);
        if (lock) await daemon.start();
        else printLine("driver", "Another Conductor is already working in this project; following it.");
      }
      const states = taskIdList.map((taskId) => showIdea(ctx, taskId, printLine));
      if (states.every((state) => state !== "open")) return states.includes("cancelled") ? 1 : 0;
      await Bun.sleep(tickMs);
    }
  } finally {
    await daemon.stop();
    lock?.release();
  }
}

function takeLock(root: string): ReturnType<typeof acquireDaemonLock> | null {
  try {
    return acquireDaemonLock(root);
  } catch (error) {
    if (error instanceof ConductorError && error.code === "conflict") return null;
    throw error;
  }
}

/** Prints what changed for one idea and says whether it has ended. */
function showIdea(
  { conductor, db }: CliContext,
  taskId: string,
  printLine: (key: string, line: string) => void,
): "open" | "done" | "cancelled" {
  const task = getTask(db, taskId);
  if (!task) return "cancelled";
  const plan = task.plan_id ? getPlan(conductor.db, task.plan_id) : null;
  if (!plan) {
    const error = readIdeaError(conductor, taskId);
    printLine(
      taskId,
      error ? `${task.title}: planning; trying again by itself after: ${error}` : `${task.title}: planning`,
    );
    return "open";
  }
  for (const step of getPlanSteps(db, plan.id)) printLine(step.id, `  ${step.key} (${step.title}): ${step.status}`);
  if (plan.status === "done") {
    printLine(taskId, `${plan.title}: done and merged`);
    return "done";
  }
  printLine(taskId, `${plan.title}: ${plan.status}`);
  return plan.status === "cancelled" ? "cancelled" : "open";
}
