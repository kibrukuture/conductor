import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { recordVerdict } from "#src/capabilities/plans/application/verdict-cache.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRow, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

function repoRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-verdict-"));
  const git = (args: string[]) => {
    const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  };
  git(["init", "-b", "master"]);
  git(["-c", "user.email=test@conductor.local", "-c", "user.name=Conductor", "commit", "--allow-empty", "-m", "base"]);
  return root;
}

function setup(): { ctx: ReturnType<typeof makeCtx>; stepId: string; runId: string; counter: string } {
  const ctx = makeCtx({ attach: true, root: repoRoot() });
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "verdict",
    goal: "verdict",
    steps: [
      {
        key: "s",
        title: "S",
        description: "d",
        acceptance: [{ kind: "command", command: "printf x >> counter.txt" }],
      },
    ],
  });
  const step = mustExist(
    checkedRow(idRowSchema, ctx.db.query("SELECT id FROM steps WHERE plan_id = ? AND key = 's'").get(plan.id)),
    "step",
  );
  ctx.db.query("UPDATE steps SET status = 'verifying' WHERE id = ?").run(step.id);
  const runId = "run-verdict";
  ctx.db
    .query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, result_commit, evidence_hash, no_code_change, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'succeeded', 'abc', 'ev1', 0, ?, ?)`,
    )
    .run(runId, step.id, ctx.sessionId, ctx.clock.now(), ctx.clock.now());
  return { ctx, stepId: step.id, runId, counter: join(ctx.root, "counter.txt") };
}

function statusOf(ctx: ReturnType<typeof makeCtx>, stepId: string): string {
  return mustExist(
    checkedRow(z.object({ status: z.string() }), ctx.db.query("SELECT status FROM steps WHERE id = ?").get(stepId)),
    "step",
  ).status;
}

function auditCount(ctx: ReturnType<typeof makeCtx>, stepId: string, action: string): number {
  return mustExist(
    checkedRow(
      countRowSchema,
      ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND entity_id = ?").get(action, stepId),
    ),
    "count",
  ).n;
}

describe("verdict reuse", () => {
  test("a passed verdict for the same run, commit and evidence is reused", async () => {
    const { ctx, stepId, runId, counter } = setup();
    recordVerdict(ctx.db, { stepId, runId, resultCommit: "abc", evidenceHash: "ev1" }, ctx.clock.now(), "accepted");
    await ctx.conductor.verifyPendingSteps();
    expect(statusOf(ctx, stepId)).toBe("done");
    expect(existsSync(counter)).toBe(false);
    const audit = mustExist(
      checkedRow(
        z.object({ after_json: z.string() }),
        ctx.db
          .query("SELECT after_json FROM audit_log WHERE action = 'step.verdict_reused' AND entity_id = ?")
          .get(stepId),
      ),
      "audit",
    );
    expect(audit.after_json).toContain("ev1");
  });

  test("a changed evidence hash runs the acceptance again", async () => {
    const { ctx, stepId, runId, counter } = setup();
    recordVerdict(ctx.db, { stepId, runId, resultCommit: "abc", evidenceHash: "ev1" }, ctx.clock.now());
    ctx.db.query("UPDATE runs SET evidence_hash = 'ev2' WHERE id = ?").run(runId);
    await ctx.conductor.verifyPendingSteps();
    expect(existsSync(counter)).toBe(true);
    expect(auditCount(ctx, stepId, "step.verdict_reused")).toBe(0);
  });

  test("a changed result commit runs the acceptance again", async () => {
    const { ctx, stepId, runId, counter } = setup();
    recordVerdict(ctx.db, { stepId, runId, resultCommit: "abc", evidenceHash: "ev1" }, ctx.clock.now());
    ctx.db.query("UPDATE runs SET result_commit = 'def' WHERE id = ?").run(runId);
    await ctx.conductor.verifyPendingSteps();
    expect(existsSync(counter)).toBe(true);
  });
});
