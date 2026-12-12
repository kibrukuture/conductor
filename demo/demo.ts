/**
 * Conductor demo: a three-step plan with one failing step that is repaired.
 *
 *   bun run demo
 *
 * Uses the in-memory SQLite database and the deterministic fake runtime, so it
 * touches nothing outside a temporary directory.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify } from "#src/agent/classifier.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const root = mkdtempSync(join(tmpdir(), "conductor-demo-"));
const db = openDatabase(":memory:");
const clock = new FixedClock(Date.now());

console.log("Workspace:", root);
console.log("\nClassifier examples:");
for (const prompt of [
  "What does the lease table do?",
  "Fix the null check in src/foo.ts",
  "Build a REST API with auth, tests, and docs",
  "Migrate the Postgres schema to SQLite across the data layer, run the test suite",
  "Check Sentry for new errors and fix them",
]) {
  const classification = classify(prompt);
  console.log(`  ${String(classification.score).padStart(3)} ${classification.decision.padEnd(9)} ${prompt}`);
}

const runtime = new FakeRuntime({
  now: () => clock.now(),
  onPrompt: (_sessionId, prompt) => {
    const key = /## Current step\n(\w+):/.exec(prompt)?.[1];
    const isRepairing = /## Previous attempt\n(?!\(none\))/.test(prompt);
    if (key === "s1") writeFileSync(join(root, "a.txt"), "one");
    if (key === "s2") writeFileSync(join(root, "b.txt"), isRepairing ? "good" : "bad");
    if (key === "s3") writeFileSync(join(root, "c.txt"), "three");
  },
});
runtime.addSession("demo-session", "demo-ws");

const conductor = new Conductor({ db, clock, runtime, ownerId: "demo-daemon", workspaceRoot: root });
const workspace = mustExist(
  conductor.registerWorkspace({ name: "demo", rootPath: root }),
  "conductor.registerWorkspace({ name:  demo , rootPa",
);
const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "demo-session" });

const request = "Build three files with tests across the workspace";
const attachment = conductor.requestAttachment(session.id, request);
console.log(`\nRequest: ${request}`);
console.log(`  score ${attachment.classification.score}, decision ${attachment.classification.decision}`);
console.log(`  reasons: ${attachment.classification.reasons.map((r) => `${r.rule}(${r.delta})`).join(", ")}`);
if (attachment.approval) {
  await conductor.decide(attachment.approval.id, "approved", "demo");
  console.log("  approved, session attached");
}

const plan = conductor.createPlan({
  sessionId: session.id,
  title: "three files",
  goal: "Create a.txt, b.txt and c.txt with the expected content.",
  steps: [
    {
      key: "s1",
      title: "first",
      description: "write a.txt",
      acceptance: [{ kind: "file", path: "a.txt", contains: "one" }],
    },
    {
      key: "s2",
      title: "second",
      description: "write b.txt",
      dependsOn: ["s1"],
      acceptance: [{ kind: "file", path: "b.txt", contains: "good" }],
    },
    {
      key: "s3",
      title: "third",
      description: "write c.txt",
      dependsOn: ["s2"],
      acceptance: [{ kind: "file", path: "c.txt", contains: "three" }],
    },
  ],
});
const submitted = conductor.submitPlan(plan.id);
if (submitted.approval) await conductor.decide(submitted.approval.id, "approved", "demo");

for (let i = 0; i < 30 && getPlan(db, plan.id)?.status !== "done"; i++) {
  await conductor.tick();
}

console.log(`\nPlan status: ${mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status}`);
for (const step of getPlanSteps(db, plan.id)) {
  console.log(`  ${step.key} ${step.status} (attempts: ${step.attempt_count})`);
}
console.log(`Runs: ${listRuns(db).length}`);
console.log(`b.txt: ${readFileSync(join(root, "b.txt"), "utf8")}`);
console.log("\nConductor status:", JSON.stringify(conductor.status()));
