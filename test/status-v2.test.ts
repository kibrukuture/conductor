import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { runBoardAction } from "#src/app/board-actions.ts";
import { runCli } from "#src/app/cli.ts";
import { callTool } from "#src/app/mcp/call-tool.ts";
import { finishStage, startStage } from "#src/capabilities/plans/index.ts";
import { captureRunFileChanges } from "#src/capabilities/runs/index.ts";
import { statusDrafts } from "#src/engine/status-model.ts";
import { recordOf } from "#src/runtime/payloads.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRow, checkedRows, idRowSchema } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function seedRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-files-"));
  roots.push(root);
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "t"]);
  writeFileSync(join(root, "a.txt"), "1\n2\n3\n");
  writeFileSync(join(root, "b.txt"), "x\ny\n");
  writeFileSync(join(root, "e.txt"), "remove me\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "base"]);
  return root;
}

describe("file change capture", () => {
  test("records added, modified, deleted, renamed and untracked files", () => {
    const root = seedRepo();
    const base = git(root, ["rev-parse", "HEAD"]);
    writeFileSync(join(root, "a.txt"), "1\n2\n3\n4\n5\n");
    git(root, ["mv", "b.txt", "d.txt"]);
    rmSync(join(root, "e.txt"));
    writeFileSync(join(root, "c.txt"), "new\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-qm", "result"]);
    const result = git(root, ["rev-parse", "HEAD"]);
    writeFileSync(join(root, "u.txt"), "u1\nu2\n");

    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "files",
      goal: "capture",
      steps: [{ key: "s", title: "s", description: "s", acceptance: [] }],
    });
    const step = mustExist(
      checkedRow(idRowSchema, ctx.db.query("SELECT id FROM steps WHERE plan_id = ?").get(plan.id)),
      "step",
    );
    ctx.db
      .query(
        `INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at)
         VALUES ('run-files', ?, ?, 1, 'succeeded', ?, ?)`,
      )
      .run(step.id, ctx.sessionId, ctx.clock.now(), ctx.clock.now());

    const written = captureRunFileChanges({
      db: ctx.db,
      runId: "run-files",
      cwd: root,
      baseCommit: base,
      resultCommit: result,
      untrackedPaths: ["u.txt"],
      now: ctx.clock.now(),
    });
    expect(written).toBe(5);
    const changes = checkedRows(
      z.object({
        path: z.string(),
        old_path: z.string().nullable(),
        change_kind: z.string(),
        additions: z.number().nullable(),
        deletions: z.number().nullable(),
      }),
      ctx.db
        .query("SELECT path, old_path, change_kind, additions, deletions FROM run_file_changes ORDER BY path")
        .all(),
    );
    expect(changes).toEqual([
      { path: "a.txt", old_path: null, change_kind: "modified", additions: 2, deletions: 0 },
      { path: "c.txt", old_path: null, change_kind: "added", additions: 1, deletions: 0 },
      { path: "d.txt", old_path: "b.txt", change_kind: "renamed", additions: 0, deletions: 0 },
      { path: "e.txt", old_path: null, change_kind: "deleted", additions: 0, deletions: 1 },
      { path: "u.txt", old_path: null, change_kind: "added", additions: 2, deletions: 0 },
    ]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toContain("5");
  });
});

describe("stage events", () => {
  test("one start and one end produce a duration and a stage row", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "stages",
      goal: "time",
      steps: [{ key: "s", title: "s", description: "s", acceptance: [] }],
    });
    const id = startStage({ db: ctx.db, planId: plan.id, stage: "final_check", now: 1_000, attempt: 1 });
    finishStage({ db: ctx.db, id, status: "passed", now: 3_500 });
    const row = mustExist(
      checkedRow(
        z.object({ status: z.string(), duration_ms: z.number(), attempt: z.number() }),
        ctx.db.query("SELECT status, duration_ms, attempt FROM plan_stage_events WHERE id = ?").get(id),
      ),
      "stage",
    );
    expect(row).toEqual({ status: "passed", duration_ms: 2_500, attempt: 1 });
  });
});

describe("draft queue", () => {
  test("ranks by priority number and exposes the purpose and steps", () => {
    const ctx = makeCtx({ attach: true });
    const first = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "second",
      goal: "second goal",
      steps: [{ key: "a", title: "A", description: "do a", acceptance: [] }],
    });
    const second = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "first",
      goal: "first goal",
      steps: [
        { key: "b", title: "B", description: "do b", acceptance: [] },
        { key: "c", title: "C", description: "do c", acceptance: [] },
      ],
    });
    ctx.db.query("UPDATE plans SET priority = 30 WHERE id = ?").run(first.id);
    ctx.db.query("UPDATE plans SET priority = 10 WHERE id = ?").run(second.id);

    const drafts = statusDrafts(ctx.db, ctx.workspaceId, 10);
    expect(drafts.map((draft) => [draft.queueRank, draft.title, draft.priority])).toEqual([
      [1, "first", 10],
      [2, "second", 30],
    ]);
    expect(drafts[0]?.goal).toBe("first goal");
    expect(drafts[0]?.steps.map((step) => step.title)).toEqual(["B", "C"]);
    expect(drafts[1]?.stepCount).toBe(1);
  });

  test("moving a draft renumbers the queue", () => {
    const ctx = makeCtx({ attach: true });
    const a = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "a",
      goal: "a",
      steps: [{ key: "a", title: "a", description: "a", acceptance: [] }],
    });
    const b = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "b",
      goal: "b",
      steps: [{ key: "b", title: "b", description: "b", acceptance: [] }],
    });
    ctx.db.query("UPDATE plans SET priority = 10 WHERE id = ?").run(a.id);
    ctx.db.query("UPDATE plans SET priority = 20 WHERE id = ?").run(b.id);
    runBoardAction({ conductor: ctx.conductor, planId: b.id, action: "priority", body: { direction: "up" } });
    const after = statusDrafts(ctx.db, ctx.workspaceId, 10);
    expect(after.map((draft) => draft.title)).toEqual(["b", "a"]);
    expect(after.map((draft) => draft.queueRank)).toEqual([1, 2]);
  });
});

describe("retire", () => {
  test("refuses a wrong title and cancels with the right one", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "retire me",
      goal: "delete safely",
      steps: [{ key: "s", title: "s", description: "s", acceptance: [] }],
    });
    expect(() =>
      runBoardAction({
        conductor: ctx.conductor,
        planId: plan.id,
        action: "retire",
        body: { confirmTitle: "wrong" },
      }),
    ).toThrow(/typed title/);
    runBoardAction({
      conductor: ctx.conductor,
      planId: plan.id,
      action: "retire",
      body: { confirmTitle: "retire me" },
    });
    const row = mustExist(
      checkedRow(z.object({ status: z.string() }), ctx.db.query("SELECT status FROM plans WHERE id = ?").get(plan.id)),
      "plan",
    );
    expect(row.status).toBe("cancelled");
  });
});

describe("priority command and MCP surface", () => {
  test("the CLI plan priority command changes the draft priority", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "cli priority",
      goal: "priority",
      steps: [{ key: "s", title: "s", description: "s", acceptance: [] }],
    });
    const output: string[] = [];
    const code = await runCli(["plan", "priority", plan.id, "7", "--reason", "cli test"], {
      conductor: ctx.conductor,
      config: DEFAULT_CONFIG,
      db: ctx.db,
      out: (text) => output.push(text),
      err: () => undefined,
    });
    expect(code).toBe(0);
    const row = mustExist(
      checkedRow(
        z.object({ priority: z.number(), priority_reason: z.string() }),
        ctx.db.query("SELECT priority, priority_reason FROM plans WHERE id = ?").get(plan.id),
      ),
      "plan",
    );
    expect(row).toEqual({ priority: 7, priority_reason: "cli test" });
  });

  test("the MCP priority tool changes the draft priority", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "mcp priority",
      goal: "priority",
      steps: [{ key: "s", title: "s", description: "s", acceptance: [] }],
    });
    const result = recordOf(
      await callTool(ctx.conductor, "conductor_plan_priority", { planId: plan.id, priority: 4, reason: "mcp test" }),
    );
    expect(result["priority"]).toBe(4);
    const row = mustExist(
      checkedRow(
        z.object({ priority: z.number(), priority_reason: z.string() }),
        ctx.db.query("SELECT priority, priority_reason FROM plans WHERE id = ?").get(plan.id),
      ),
      "plan",
    );
    expect(row.priority).toBe(4);
    expect(row.priority_reason).toBe("mcp test");
  });

  test("the MCP status card tool starts and stops the live page", async () => {
    const ctx = makeCtx({ attach: true });
    const started = recordOf(await callTool(ctx.conductor, "conductor_status_card", { action: "start", port: 0 }));
    const url = typeof started["url"] === "string" ? started["url"] : "";
    expect(url).toContain("/status-card");
    const page = await fetch(url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Finish stages");
    const stopped = recordOf(await callTool(ctx.conductor, "conductor_status_card", { action: "stop" }));
    expect(stopped["running"]).toBe(false);
  });
});

describe("plan hard delete", () => {
  test("the CLI refuses a wrong title and deletes with the exact title", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "delete cli",
      goal: "delete",
      steps: [{ key: "s", title: "s", description: "s", acceptance: [] }],
    });
    const wrong = await runCli(["plan", "delete", plan.id, "--confirm", "wrong"], {
      conductor: ctx.conductor,
      config: DEFAULT_CONFIG,
      db: ctx.db,
      out: () => undefined,
      err: () => undefined,
    }).catch(() => 1);
    expect(wrong).toBe(1);
    expect(ctx.db.query("SELECT id FROM plans WHERE id = ?").get(plan.id)).not.toBeNull();
    const code = await runCli(["plan", "delete", plan.id, "--confirm", "delete cli"], {
      conductor: ctx.conductor,
      config: DEFAULT_CONFIG,
      db: ctx.db,
      out: () => undefined,
      err: () => undefined,
    });
    expect(code).toBe(0);
    expect(ctx.db.query("SELECT id FROM plans WHERE id = ?").get(plan.id)).toBeNull();
  });

  test("the MCP tool refuses a live run and deletes otherwise", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "delete mcp",
      goal: "delete",
      steps: [{ key: "s", title: "s", description: "s", acceptance: [] }],
    });
    const step = mustExist(
      checkedRow(idRowSchema, ctx.db.query("SELECT id FROM steps WHERE plan_id = ?").get(plan.id)),
      "step",
    );
    ctx.db
      .query(
        `INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at)
         VALUES ('run-live-delete', ?, ?, 1, 'running', ?, ?)`,
      )
      .run(step.id, ctx.sessionId, ctx.clock.now(), ctx.clock.now());
    let refused = false;
    try {
      await callTool(ctx.conductor, "conductor_plan_delete", { planId: plan.id, confirmTitle: "delete mcp" });
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
    ctx.db.query("UPDATE runs SET status = 'failed' WHERE id = 'run-live-delete'").run();
    await callTool(ctx.conductor, "conductor_plan_delete", { planId: plan.id, confirmTitle: "delete mcp" });
    expect(ctx.db.query("SELECT id FROM plans WHERE id = ?").get(plan.id)).toBeNull();
  });
});
