#!/usr/bin/env bun
/**
 * Paired continuation eval, Compact-Bench style.
 *
 *   bun run bench/compaction-paired.ts
 *
 * For each scenario: run a plan to a midpoint, snapshot the database, finish
 * (baseline), restore, replace the session tape with the projection, continue,
 * and compare. The fake runtime only does a step's work when a planted detail
 * is visible in the current tape, so isLost context shows as a damaged run.
 */
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CompactionPolicy, projectSession } from "#src/capabilities/compaction/index.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist, rows as rowsOf } from "#src/shared/core.ts";
import { type Database, openDatabase } from "#src/shared/db.ts";

export interface Scenario {
  name: string;
  detail: string;
  filler: number;
}

export const SCENARIOS: Scenario[] = [
  { name: "a file path", detail: "src/detail_one.ts", filler: 20 },
  { name: "an error string", detail: "Error PAIR_TWO: cannot resolve", filler: 25 },
  { name: "a command", detail: "bun run pair_three", filler: 30 },
  { name: "a version", detail: "v9.9.3", filler: 35 },
  { name: "an id", detail: "01M93RGHTSE99204HJZ1WKK6A7", filler: 40 },
  { name: "a decision", detail: "decision: keep the wal", filler: 45 },
];

export const PAIRED_POLICY: CompactionPolicy = {
  keepRecentItems: 4,
  toolResultMaxChars: 600,
  proseTokens: 400,
  maxSummaryPasses: 2,
  maxFacts: 100,
};
export const AGGRESSIVE_POLICY: CompactionPolicy = {
  keepRecentItems: 0,
  toolResultMaxChars: 0,
  proseTokens: 0,
  maxSummaryPasses: 0,
  maxFacts: 0,
};

const DAY = 86_400_000;

export interface Outcome {
  baseline: string;
  compacted: string;
  classification: "preserved" | "damaged" | "rescued" | "unsolved";
  detailRetained: boolean;
}

function tapeText(db: Database): string {
  return rowsOf<{ payload_json: string }>(db.query("SELECT payload_json FROM events").all())
    .map((row) => row.payload_json)
    .join("\n");
}

/**
 * One scenario. `policy` null means the compacted leg is skippedModels and only the
 * baseline is returned, otherwise the midpoint is restored and projected.
 */
export async function runScenario(scenario: Scenario, policy: CompactionPolicy): Promise<Outcome> {
  const dir = mkdtempSync(join(tmpdir(), "conductor-paired-"));
  const dbPath = join(dir, "paired.db");
  const snapshotPath = join(dir, "midpoint.db");
  let db = openDatabase(dbPath);
  const clock = new FixedClock(1_700_000_000_000);
  let activeDb = db;
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_sessionId, prompt) => {
      const key = /## Current step\n(\w+):/.exec(prompt)?.[1];
      if (!key || key === "s1") return;
      // The agent only knows the detail if it is still in its visible history.
      if (tapeText(activeDb).includes(scenario.detail)) {
        writeFileSync(join(dir, `out-${key}.txt`), "ok");
      }
    },
  });
  runtime.addSession("rt-1", "ws");
  const make = (database: Database) =>
    new Conductor({ db: database, clock, runtime, ownerId: "paired", workspaceRoot: dir });
  let conductor = make(db);
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "paired", rootPath: dir }),
    "conductor.registerWorkspace({ name:  paired , root",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "paired");

  // The planted detail, buried at the end of an early, long event.
  conductor.ingestRuntimeEvent({
    source: "opencode",
    sourceEventId: "detail",
    type: "turn_completed",
    payload: { sessionId: "rt-1", summary: `${"x".repeat(2000)} ${scenario.detail}` },
    receivedAt: clock.now(),
  });
  for (let n = 0; n < scenario.filler; n++) {
    conductor.ingestRuntimeEvent({
      source: "opencode",
      sourceEventId: `f${n}`,
      type: "turn_completed",
      payload: { sessionId: "rt-1", summary: `filler turn ${n} ${"y".repeat(300)}` },
      receivedAt: clock.now() + n + 1,
    });
  }

  const plan = conductor.createPlan({
    sessionId: session.id,
    title: `paired ${scenario.name}`,
    goal: "finish after compaction",
    steps: [
      { key: "s1", title: "setup", description: "d", acceptance: [] },
      {
        key: "s2",
        title: "second",
        description: "d",
        dependsOn: ["s1"],
        acceptance: [{ kind: "file", path: "out-s2.txt", contains: "ok" }],
      },
      {
        key: "s3",
        title: "third",
        description: "d",
        dependsOn: ["s2"],
        acceptance: [{ kind: "file", path: "out-s3.txt", contains: "ok" }],
      },
    ],
  });
  const submitted = conductor.submitPlan(plan.id);
  await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "paired");

  const drive = async (target: Conductor) => {
    for (let i = 0; i < 40; i++) {
      const status = mustExist(getPlan(target.db, plan.id), "getPlan(target.db, plan.id)").status;
      if (["done", "blocked", "cancelled"].includes(status)) return status;
      await target.tick();
    }
    return mustExist(getPlan(target.db, plan.id), "getPlan(target.db, plan.id)").status;
  };

  // Midpoint: stop the moment the first step is done, a few steps before the end.
  for (let i = 0; i < 10; i++) {
    if (getPlanSteps(db, plan.id).find((step) => step.key === "s1")?.status === "done") break;
    await conductor.tick();
  }
  const midpoint = mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status;
  db.exec(`VACUUM INTO '${snapshotPath}'`);

  const baseline = await drive(conductor);

  // Restore the midpoint and replace the tape with the projection.
  db.close();
  copyFileSync(snapshotPath, dbPath);
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  db = openDatabase(dbPath);
  activeDb = db;
  conductor = make(db);
  await conductor.recover();
  // Resolve the run that was in flight at the snapshot now, not after the age window.
  await conductor.reconcileUncertain(0);
  // The baseline's side effects must not leak into the compacted leg.
  for (const entry of readdirSync(dir)) {
    if (/^out-.*\.txt$/.test(entry)) rmSync(join(dir, entry), { force: true });
  }
  const projection = projectSession(db, session.id, policy);
  db.query("DELETE FROM events WHERE source = 'opencode'").run();
  let at = clock.now();
  for (const item of projection.entries) {
    db.query(
      `INSERT INTO events (id, source, source_event_id, type, payload_json, received_at, dedupe_key, status, created_at, updated_at)
       VALUES (?, 'opencode', ?, 'turn_completed', ?, ?, ?, 'processed', ?, ?)`,
    ).run(
      `proj-${item.id}`,
      `proj-${item.id}`,
      JSON.stringify({ sessionId: "rt-1", summary: item.text }),
      at++,
      `proj-${item.id}`,
      at,
      at,
    );
  }
  const compacted = await drive(conductor);
  const detailRetained = projection.entries.some((item) => item.text.includes(scenario.detail));

  const classification: Outcome["classification"] =
    baseline === "done" && compacted === "done"
      ? "preserved"
      : baseline === "done" && compacted !== "done"
        ? "damaged"
        : baseline !== "done" && compacted === "done"
          ? "rescued"
          : "unsolved";
  void midpoint;
  void DAY;
  db.close();
  rmSync(dir, { recursive: true, force: true });
  return { baseline, compacted, classification, detailRetained };
}

/** Runs every scenario under one policy and returns the outcomes. */
export async function runPairedEval(policy: CompactionPolicy): Promise<{ scenario: Scenario; outcome: Outcome }[]> {
  const results: { scenario: Scenario; outcome: Outcome }[] = [];
  for (const scenario of SCENARIOS) results.push({ scenario, outcome: await runScenario(scenario, policy) });
  return results;
}

if (import.meta.main) {
  console.log("normal policy");
  let damaged = 0;
  for (const { scenario, outcome } of await runPairedEval(PAIRED_POLICY)) {
    console.log(
      `${scenario.name.padEnd(16)} baseline=${outcome.baseline.padEnd(8)} compacted=${outcome.compacted.padEnd(8)} ${outcome.classification.padEnd(10)} detail=${outcome.detailRetained ? "kept" : "LOST"}`,
    );
    if (outcome.classification === "damaged") damaged++;
  }

  console.log("\naggressive policy (must detect damage)");
  let aggressiveDamaged = 0;
  for (const { scenario, outcome } of await runPairedEval(AGGRESSIVE_POLICY)) {
    console.log(
      `${scenario.name.padEnd(16)} baseline=${outcome.baseline.padEnd(8)} compacted=${outcome.compacted.padEnd(8)} ${outcome.classification.padEnd(10)} detail=${outcome.detailRetained ? "kept" : "LOST"}`,
    );
    if (outcome.classification === "damaged") aggressiveDamaged++;
  }

  if (damaged > 0) {
    console.error(`\n${damaged} scenario(s) damaged by the normal policy`);
    process.exit(1);
  }
  if (aggressiveDamaged === 0) {
    console.error("\nthe aggressive policy damaged nothing: the eval cannot detect loss");
    process.exit(1);
  }
  console.log(
    `\npaired eval OK: ${SCENARIOS.length} preserved, ${aggressiveDamaged} damaged under the aggressive policy`,
  );
}
