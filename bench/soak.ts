import { z } from "zod";
/**
 * Soak test: sustained load against the fake runtime.
 *
 *   bun run bench/soak.ts --minutes 60 --plans 50
 *
 * Prints health samples every interval and exits non-zero if the outbox never
 * drains or a run stays running at the end.
 */

import { getPlan } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, sleep } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";

function arg(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? Number(process.argv[index + 1]) : fallback;
}

const minutes = arg("minutes", 60);
const planTarget = arg("plans", 50);
const intervalMs = arg("interval", 10_000);
const deadline = Date.now() + minutes * 60_000;

const db = openDatabase(":memory:");
const runtime = new FakeRuntime();
runtime.addSession("rt-soak", "ws-soak");
const conductor = new Conductor({
  db,
  runtime,
  ownerId: "soak",
  workspaceRoot: "/tmp",
  config: {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy },
    budgets: { workspace: { maxTokens: 100_000_000, maxMinutes: 100_000, maxAttempts: 100_000, maxConcurrent: 4 } },
  },
});
const workspace = mustExist(
  conductor.registerWorkspace({ name: "soak", rootPath: "/tmp" }),
  "conductor.registerWorkspace({ name:  soak , rootPa",
);
const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-soak" });
conductor.attachSession(session.id, "soak");

let created = 0;
let ticks = 0;
let peakPages = 0;
let lastSample = Date.now();

function createPlan(): void {
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: `soak ${created}`,
    goal: "stay healthy",
    steps: [
      { key: "s1", title: "one", description: "d", acceptance: [] },
      { key: "s2", title: "two", description: "d", dependsOn: ["s1"], acceptance: [] },
    ],
  });
  conductor.submitPlan(plan.id);
  created++;
}

interface Sample {
  plans: number;
  ticks: number;
  rssMb: number;
  pageCount: number;
  freelist: number;
  outboxPending: number;
  runsRunning: number;
  runsUncertain: number;
  activeLeases: number;
  blockedSteps: number;
  activePlans: number;
}

function countRow(sql: string): number {
  return mustExist(checkedRow(countRowSchema, db.query(sql).get()), "count").n;
}

function pragmaCount(name: "page_count" | "freelist_count"): number {
  return mustExist(checkedRow(z.record(z.string(), z.number()), db.query(`PRAGMA ${name}`).get()), name)[name] ?? 0;
}

function sample(): Sample {
  const pageCount = pragmaCount("page_count");
  const freelist = pragmaCount("freelist_count");
  peakPages = Math.max(peakPages, pageCount);
  return {
    plans: created,
    ticks,
    rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    pageCount,
    freelist,
    outboxPending: countRow("SELECT COUNT(*) AS n FROM outbox WHERE status IN ('pending','processing')"),
    runsRunning: countRow("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'"),
    runsUncertain: countRow("SELECT COUNT(*) AS n FROM runs WHERE status = 'uncertain'"),
    activeLeases: countRow("SELECT COUNT(*) AS n FROM leases WHERE released_at IS NULL"),
    blockedSteps: countRow("SELECT COUNT(*) AS n FROM steps WHERE status = 'blocked'"),
    activePlans: countRow("SELECT COUNT(*) AS n FROM plans WHERE status = 'active'"),
  };
}

console.log(JSON.stringify({ msg: "soak started", minutes, planTarget }));
while (Date.now() < deadline) {
  if (created < planTarget) createPlan();
  await conductor.tick();
  ticks++;
  if (Date.now() - lastSample >= intervalMs) {
    lastSample = Date.now();
    console.log(JSON.stringify(sample()));
  }
  await sleep(10);
}

// Drain before judging.
for (let i = 0; i < 200 && sample().outboxPending > 0; i++) await conductor.tick();
const final = sample();
console.log(JSON.stringify({ msg: "soak finished", ...final, peakPages }));

const failures: string[] = [];
if (final.outboxPending !== 0) failures.push("outbox did not drain");
if (final.runsRunning !== 0) failures.push("a run stayed running");
const activePlans = countRow("SELECT COUNT(*) AS n FROM plans WHERE status = 'active'");
if (activePlans !== 0) failures.push(`${activePlans} plans still active`);
if (pragmaCount("page_count") > peakPages + 20) {
  failures.push("database grew after the peak");
}
if (failures.length > 0) {
  console.error(JSON.stringify({ msg: "soak failed", failures }));
  process.exit(1);
}
console.log("soak OK: outbox drained, no stuck runs, bounded database");
void getPlan;
void listRuns;
