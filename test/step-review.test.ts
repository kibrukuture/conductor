import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runsProgram, storedAcceptance } from "#src/agent/acceptance.ts";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import { runCli } from "#src/app/cli.ts";
import { stepRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import { listPlans, settleStepReview } from "#src/capabilities/plans/index.ts";
import { createPlanningRequest, getPlanningRequest } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { type Clock, mustExist, toJson } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { makeCtx, projectDir, standInCompliantCheck } from "#test/conductor-fixture.ts";

const PROOF = `bun -e "if (!require('node:fs').existsSync('added.txt')) process.exit(1)"`;

function fenced(reply: unknown): string {
  return `\`\`\`json\n${JSON.stringify(reply)}\n\`\`\``;
}

function correction(replacements: { criterion: number; command: string; reason: string }[]): string {
  return fenced({
    verdict: "step_is_wrong",
    reason: "the file never holds that text",
    title: "write the file",
    description: "create added.txt",
    replacements,
  });
}

/** A step stuck after a verification in which `failedCriteria` failed, with a judge who was asked. */
function stuckStep(acceptance: AcceptanceCriterion[], failedCriteria: number[]) {
  const ctx = makeCtx({ attach: true });
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "t",
    goal: "g",
    steps: [{ key: "one", title: "old title", description: "old", acceptance }],
  });
  const now = ctx.clock.now();
  const step = () =>
    mustExist(
      checkedRow(stepRowSchema, ctx.db.query("SELECT * FROM steps WHERE plan_id = ?").get(plan.id)),
      "the step",
    );
  ctx.db.query("UPDATE steps SET status = 'blocked', attempt_count = 3 WHERE id = ?").run(step().id);
  ctx.db
    .query(
      "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES ('rn', ?, ?, 1, 'succeeded', ?, ?)",
    )
    .run(step().id, ctx.sessionId, now, now);
  ctx.db
    .query(
      "INSERT INTO attempts (id, run_id, number, prompt_hash, failure_json, created_at, updated_at) VALUES ('at', 'rn', 1, 'h', ?, ?, ?)",
    )
    .run(toJson({ summary: "command: exit 1", output: "", failedCriteria }), now, now);
  const request = createPlanningRequest(ctx.db, {
    id: "judge-1",
    sessionId: ctx.sessionId,
    stepId: step().id,
    goal: "judge",
    now,
  });
  const reply = (summary: string) => {
    settleStepReview(ctx.conductor, request, { summary }, now);
    return mustExist(getPlanningRequest(ctx.db, request.id), "request");
  };
  return { ...ctx, step, reply };
}

describe("a stuck step is judged", () => {
  const ACCEPTANCE: AcceptanceCriterion[] = [
    { kind: "command", command: "bun test" },
    { kind: "command", command: "grep -q nothing added.txt" },
    { kind: "artifact", path: "proof.json", minBytes: 64 },
  ];

  test("a failed criterion is replaced; the rest stays, and the old version is kept", () => {
    const { db, step, reply } = stuckStep(ACCEPTANCE, [1, 2]);
    expect(reply(correction([{ criterion: 1, command: PROOF, reason: "runs it" }])).status).toBe("draft_created");
    expect(step().title).toBe("write the file");
    expect(storedAcceptance(step().acceptance_json)).toEqual([
      { kind: "command", command: "bun test" },
      { kind: "command", command: PROOF },
      { kind: "artifact", path: "proof.json", minBytes: 64 },
    ]);
    const history = checkedRow(
      z.object({ before_json: z.string(), after_json: z.string() }),
      db.query("SELECT before_json, after_json FROM audit_log WHERE action = 'step.contract_corrected'").get(),
    );
    expect(history?.before_json).toContain("grep -q nothing");
    expect(history?.after_json).toContain("the file never holds that text");
  });

  const REFUSED: Readonly<Record<string, string>> = {
    "a criterion that passed": correction([{ criterion: 0, command: PROOF, reason: "r" }]),
    "evidence Conductor asked for": correction([{ criterion: 2, command: PROOF, reason: "r" }]),
    "a criterion that does not exist": correction([{ criterion: 7, command: PROOF, reason: "r" }]),
    "the same criterion twice": correction([
      { criterion: 1, command: PROOF, reason: "r" },
      { criterion: 1, command: "bun --version", reason: "r" },
    ]),
    "a command that runs no program": correction([{ criterion: 1, command: "test -f added.txt", reason: "r" }]),
    "a command that cannot fail": correction([{ criterion: 1, command: "bun test || true", reason: "r" }]),
    "a forbidden file": correction([{ criterion: 1, command: "bun run types/a.d.ts", reason: "r" }]),
    "no replacement": correction([]),
    "no reason": correction([{ criterion: 1, command: PROOF, reason: " " }]),
    "prose instead of a verdict": "The step looks wrong to me.",
  };
  for (const [name, summary] of Object.entries(REFUSED)) {
    test(`${name} is refused and the step stays as it was`, () => {
      const { step, reply } = stuckStep(ACCEPTANCE, [1, 2]);
      const before = step();
      expect(reply(summary).status).toBe("failed");
      expect(step()).toEqual(before);
    });
  }

  test("a step that is right stays as it was", () => {
    const { step, reply } = stuckStep(ACCEPTANCE, [1]);
    const before = step();
    expect(reply(fenced({ verdict: "step_is_right", reason: "the file is empty" })).status).toBe("cancelled");
    expect(step()).toEqual(before);
  });

  test("only a command that runs a program counts as proof", () => {
    for (const command of ["bun test", 'test "$(bun run a.ts)" = "1"', "cd a && npm test", PROOF]) {
      expect(runsProgram(command)).toBe(true);
    }
    for (const command of [
      "true",
      "test -s a.ts",
      "grep -q bun a.ts",
      "cat bun.lock",
      'echo "bun test"',
      "bun test || true",
      "bun",
    ]) {
      expect(runsProgram(command)).toBe(false);
    }
  });
});

/** Plans one step nobody can pass, says so when asked to do it, and judges it as `verdict` says. */
function runImpossibleStep(verdict: (count: number) => string) {
  const judgePrompts: { sessionId: string; prompt: string }[] = [];
  const workSessions = new Set<string>();
  const plan = fenced({
    title: "add a file",
    goal: "added.txt exists",
    steps: [
      {
        key: "add",
        title: "write it",
        description: "create added.txt",
        acceptance: [{ kind: "command", command: "grep -q impossible added.txt" }],
      },
    ],
  });
  const runtime: FakeRuntime = new FakeRuntime({
    onPrompt: (sessionId, prompt) => {
      const reply = (summary: string) => runtime.scriptSession(sessionId, [{ outcome: "ok", payload: { summary } }]);
      if (prompt.includes("__planning")) reply(plan);
      else if (prompt.includes("__step_review")) {
        judgePrompts.push({ sessionId, prompt });
        reply(verdict(judgePrompts.length));
      } else {
        const workDir = /Work in (\S+) on branch/.exec(prompt)?.[1];
        if (!workDir) return;
        workSessions.add(sessionId);
        writeFileSync(join(workDir, "added.txt"), "added\n");
        reply("This step cannot be passed: the check looks for a word nobody asked for.");
      }
    },
  });
  const startedAt = Date.now();
  const clock: Clock = { now: () => startedAt + (Date.now() - startedAt) * 1000 };
  const root = projectDir();
  const db = openDatabase(":memory:");
  const config = { ...DEFAULT_CONFIG, daemon: { ...DEFAULT_CONFIG.daemon, tickMs: 5 } };
  const conductor = new Conductor({
    checkTarget: standInCompliantCheck,
    db,
    clock,
    runtime,
    ownerId: "daemon",
    workspaceRoot: root,
    config,
  });
  conductor.registerWorkspace({ name: "w", rootPath: root });
  return {
    judgePrompts,
    workSessions,
    root,
    db,
    start: () => runCli(["run", "Add a file"], { conductor, db, config, out: () => {} }),
  };
}

test("a step nobody can pass is judged, corrected and merged", async () => {
  const run = runImpossibleStep(() => correction([{ criterion: 0, command: PROOF, reason: "the file is the result" }]));
  expect(await run.start()).toBe(0);
  expect(existsSync(join(run.root, "added.txt"))).toBe(true);
  expect(listPlans(run.db).map((plan) => plan.status)).toEqual(["done"]);
  expect(run.judgePrompts).toHaveLength(1);
  const [judge] = run.judgePrompts;
  expect(run.workSessions.has(judge?.sessionId ?? "")).toBe(false);
  expect(judge?.prompt).toContain("a word nobody asked for");
  expect(judge?.prompt).toContain("0. [failed, may be replaced]");
}, 60_000);

test("a judge with a useless answer does not stop the repairs, and is asked again later", async () => {
  const run = runImpossibleStep((count) =>
    count === 1 ? "no idea" : correction([{ criterion: 0, command: PROOF, reason: "the file is the result" }]),
  );
  expect(await run.start()).toBe(0);
  expect(run.judgePrompts).toHaveLength(2);
  expect(listPlans(run.db).map((plan) => plan.status)).toEqual(["done"]);
}, 60_000);
