import type { CliContext, parseArgs } from "#src/app/cli/setup.ts";
import { Daemon } from "#src/app/daemon.ts";
import type { TerminalOutput } from "#src/app/live/live-terminal.ts";
import { ProgressTerminal, REDRAW_MS } from "#src/app/live/progress-terminal.ts";
import { pausedText } from "#src/app/live/run-snapshot.ts";
import { savedWorkLines } from "#src/app/live/saved-work.ts";
import {
  getPlan,
  getPlanSteps,
  latestIdeaId,
  listUnfinishedIdeas,
  readIdeaError,
  readLeftFindings,
  readRefusal,
  submitIdea,
} from "#src/capabilities/plans/index.ts";
import { ensureProjectRepository } from "#src/capabilities/truth/index.ts";
import { getTask } from "#src/engine/domain.ts";
import { ConductorError } from "#src/shared/core.ts";
import { acquireDaemonLock, isDaemonAlive } from "#src/telemetry/selfcheck.ts";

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
  if (command === "status" && ctx.terminal) return watchIdeas(ctx, ctx.terminal);
  if (command !== "run") return null;
  const { conductor } = ctx;
  const ideaText = parsed.positionalArgs.slice(1).join(" ").trim();
  const repository = await ensureProjectRepository(conductor.workspaceRoot);
  // Without an order, old code of the project is work too.
  conductor.canStartCleanUp = !ideaText;
  if (!ideaText && (await findWork(conductor)).length === 0) {
    throw new ConductorError("invalid_input", 'nothing is unfinished here; pass an idea: conductor run "<idea>"');
  }
  for (const line of savedWorkLines(repository)) ctx.out(line);
  const isQuiet = parsed.flags["quiet"] === true;
  // The owner asked for work, so an earlier stop is over. The chat's own run never decides that.
  if (!isQuiet && conductor.isKilled()) conductor.resume("cli");
  const firstIds = ideaText ? [submitIdea(conductor, ideaText).id] : unfinishedIds(conductor);
  return untilStopped(async (signal) => {
    let code = await followIdeas(ctx, firstIds, { signal, isQuiet });
    // Orders given meanwhile are part of "whatever is unfinished".
    while (!ideaText && !signal.aborted && !conductor.isKilled()) {
      const nextIds = await findWork(conductor);
      if (nextIds.length === 0) break;
      code = await followIdeas(ctx, nextIds, { signal, isQuiet });
    }
    const left = readLeftFindings(conductor.db, conductor.workspaceRoot);
    if (ideaText && left && left.count > 0) {
      ctx.out(`${left.count} findings are left in old code. "conductor run" without an order cleans it up.`);
    }
    return code;
  });
}

/** The open orders, or a clean-up of old code when there is none. */
async function findWork(conductor: CliContext["conductor"]): Promise<string[]> {
  if (unfinishedIds(conductor).length === 0 && !isDaemonAlive(conductor.workspaceRoot))
    await conductor.advanceCleanUp();
  return unfinishedIds(conductor);
}

function unfinishedIds(conductor: CliContext["conductor"]): string[] {
  return listUnfinishedIdeas(conductor).map((task) => task.id);
}

/** Runs `work` until it ends. Ctrl+C asks it to stop; a second one ends the program at once. */
async function untilStopped(work: (signal: AbortSignal) => Promise<number>): Promise<number> {
  const stop = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(130);
    stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    return await work(stop.signal);
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

/** `conductor status` in a terminal: the same screen, only looking. Closing it stops nothing. */
async function watchIdeas(ctx: CliContext, terminal: TerminalOutput): Promise<number> {
  const { conductor } = ctx;
  const openIds = listUnfinishedIdeas(conductor).map((task) => task.id);
  const lastId = openIds.length > 0 ? null : latestIdeaId(conductor);
  const progressTerminal = new ProgressTerminal(conductor, terminal);
  if (openIds.length === 0) {
    await progressTerminal.finish(
      lastId ? [lastId] : [],
      lastId ? "Nothing is running now. This was the last one." : "",
    );
    return 0;
  }
  const isDaemonActive = isDaemonAlive(conductor.workspaceRoot);
  const hint = isDaemonActive
    ? "Ctrl+C closes this screen; the work goes on."
    : 'Not running now. "conductor run" in this folder continues it.';
  if (!isDaemonActive) {
    await progressTerminal.finish(openIds, hint);
    return 0;
  }
  return untilStopped(async (signal) => {
    try {
      while (!signal.aborted) {
        const { ideas } = await progressTerminal.draw(openIds, hint);
        if (ideas.every((idea) => idea.state === "merged" || idea.state === "cancelled")) break;
        await Bun.sleep(REDRAW_MS);
      }
      await progressTerminal.finish(openIds, "");
      return 0;
    } finally {
      progressTerminal.close();
    }
  });
}

/** Drives, or watches another daemon drive, until every idea has ended. */
async function followIdeas(
  ctx: CliContext,
  taskIdList: readonly string[],
  { signal, isQuiet }: { readonly signal: AbortSignal; readonly isQuiet: boolean },
): Promise<number> {
  const { conductor } = ctx;
  const { tickMs } = ctx.config.daemon;
  const daemon = new Daemon(conductor, tickMs);
  const progressTerminal = ctx.terminal ? new ProgressTerminal(conductor, ctx.terminal) : null;
  const shownLines = new Map<string, string>();
  const printLine = (key: string, line: string) => {
    if (shownLines.get(key) === line) return;
    shownLines.set(key, line);
    if (!progressTerminal) ctx.out(line);
  };
  let lock: ReturnType<typeof acquireDaemonLock> | null = null;
  try {
    for (;;) {
      if (signal.aborted) {
        if (progressTerminal)
          await progressTerminal.finish(taskIdList, 'Stopped. "conductor run" in this folder continues.');
        else ctx.out("Stopped. Run `conductor run` here to continue.");
        return 130;
      }
      // Stopped in the chat: a run nobody looks at has nothing left to wait for.
      if (isQuiet && conductor.isKilled()) return 130;
      await progressTerminal?.draw(taskIdList, 'Ctrl+C stops safely. "conductor run" continues.');
      if (!lock) {
        // Another daemon may be driving this project. If it dies, this one takes over.
        lock = takeLock(conductor.workspaceRoot);
        if (lock) await daemon.start();
        else printLine("driver", "Another Conductor is already working in this project; following it.");
      }
      const states = taskIdList.map((taskId) => showIdea(ctx, taskId, printLine));
      if (states.every((state) => state !== "open")) {
        await progressTerminal?.finish(taskIdList, "");
        return states.includes("cancelled") ? 1 : 0;
      }
      await Bun.sleep(progressTerminal ? REDRAW_MS : tickMs);
    }
  } finally {
    progressTerminal?.close();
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
  if (task.status === "dropped") {
    const refusal = readRefusal(conductor, taskId);
    printLine(taskId, refusal ? `${task.title}: not done. ${refusal}` : `${task.title}: cancelled`);
    return "cancelled";
  }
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
  const statusText = plan.status === "paused" ? pausedText(conductor, plan) : plan.status;
  printLine(taskId, `${plan.title}: ${statusText}`);
  return plan.status === "cancelled" ? "cancelled" : "open";
}
