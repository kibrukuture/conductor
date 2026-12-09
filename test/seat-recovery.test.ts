import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allocateSeat, getSeat, getSession, recoverSeat } from "#src/capabilities/sessions/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

const createdRoots: string[] = [];

afterEach(() => {
  for (const root of createdRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(root: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-recovery-"));
  createdRoots.push(root);
  git(root, "init", "-q", "-b", "master");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "README.md"), "A\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "A");
  return root;
}

function setup() {
  const root = makeRepo();
  const ctx = makeCtx({ root, attach: true });
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "recover",
    goal: "goal",
    steps: [
      {
        key: "s1",
        title: "s1",
        description: "s1",
        acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
      },
    ],
  });
  return { ctx, plan, root };
}

describe("seat recovery", () => {
  test("a live thread is reattached in place", async () => {
    const { ctx, plan } = setup();
    const seat = await allocateSeat(ctx.conductor, plan.id);
    const sessionsBefore = mustExist(
      ctx.db.query("SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?").get(ctx.workspaceId),
      "row",
    );
    const runtimeSessionBefore = mustExist(getSession(ctx.db, seat.sessionId), "row").runtime_session_id;

    const result = await recoverSeat(ctx.conductor, seat.id);

    expect(result?.action).toBe("reattached");
    expect(result?.seat.id).toBe(seat.id);
    expect(mustExist(getSession(ctx.db, seat.sessionId), "row").runtime_session_id).toBe(runtimeSessionBefore);
    const sessionsAfter = mustExist(
      ctx.db.query("SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?").get(ctx.workspaceId),
      "row",
    );
    expect(sessionsAfter).toEqual(sessionsBefore);
  });

  test("a dead thread gets a new seat on the same worktree, never the parent", async () => {
    const { ctx, plan } = setup();
    const seat = await allocateSeat(ctx.conductor, plan.id);
    expect(seat.worktreePath).not.toBeNull();
    ctx.runtime.deleteSession(seat.runtimeSessionId);

    const result = await recoverSeat(ctx.conductor, seat.id);

    expect(result?.action).toBe("reallocated");
    const replacement = mustExist(result?.seat, "replacement");
    expect(replacement.id).not.toBe(seat.id);
    expect(replacement.status).toBe("active");
    expect(replacement.planId).toBe(plan.id);
    expect(replacement.sessionId).not.toBe(seat.sessionId);
    expect(replacement.sessionId).not.toBe(plan.session_id);
    expect(replacement.worktreePath).toBe(seat.worktreePath);
    expect(replacement.runtimeSessionId).not.toBe(seat.runtimeSessionId);

    expect(getSeat(ctx.db, seat.id)?.releasedAt).not.toBeNull();
    expect(mustExist(getSession(ctx.db, seat.sessionId), "row").detached_at).not.toBeNull();
    expect(mustExist(getSession(ctx.db, replacement.sessionId), "row").attached_at).not.toBeNull();
    await ctx.runtime.getSession(replacement.runtimeSessionId);
    expect(mustExist(getSession(ctx.db, plan.session_id), "row").id).toBe(ctx.sessionId);
  });
});
