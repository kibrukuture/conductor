import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getPlanSteps, runFinalGates, type VerificationHost, verifyStep } from "#src/capabilities/plans/index.ts";
import { captureEvidence } from "#src/capabilities/truth/index.ts";
import { replayCast } from "#src/capabilities/visual/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { asRecord, FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonLogger } from "#src/shared/logging.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";
import { workspaceStateDir } from "#src/shared/state-dir.ts";
import { standInProject } from "#test/conductor-fixture.ts";
import { readEvidenceManifest } from "#test/evidence-reads.ts";

const NOW = 1_700_000_000_000;
const PASSING = "printf 'wired evidence\\n'; sleep 1";
const FAILING = "printf 'boom\\n'; exit 3";

async function sha256(path: string): Promise<string> {
  return new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
}

function setup(root: string) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(NOW);
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon",
    workspaceRoot: root,
    config: DEFAULT_CONFIG,
  });
  const workspace = mustExist(conductor.registerWorkspace({ name: "w", rootPath: root }), "workspace");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, conductor, session, runtime };
}

function hostFor(base: {
  db: ReturnType<typeof openDatabase>;
  conductor: Conductor;
  runtime: FakeRuntime;
}): VerificationHost {
  return {
    db: base.db,
    config: base.conductor.config,
    now: () => NOW,
    runtime: base.runtime,
    runtimes: { [base.runtime.id]: base.runtime },
    logger: jsonLogger("error"),
    changedFiles: () => [],
    ...standInProject,
  };
}

function audits(db: ReturnType<typeof openDatabase>, action: string, entityId: string): Record<string, unknown>[] {
  return checkedRows(
    z.object({ after_json: z.string() }),
    db.query("SELECT after_json FROM audit_log WHERE action = ? AND entity_id = ? ORDER BY at").all(action, entityId),
  ).map((entry) => {
    const decoded: unknown = JSON.parse(entry.after_json);
    return asRecord(decoded) ?? {};
  });
}

describe("recorded command criteria", () => {
  test("a passing recorded command lists a cast and a video in the bundle", async () => {
    const outputRoot = join(mkdtempSync(join(tmpdir(), "terminal-wiring-bundle-")), "evidence");
    const bundle = await captureEvidence({
      outputRoot,
      stepId: "step-1",
      runId: "run-1",
      commands: [{ command: PASSING, record: true }],
    });
    expect(bundle.manifest.commands[0]?.exitCode).toBe(0);
    const terminal = bundle.manifest.terminal ?? [];
    expect(terminal).toHaveLength(1);
    const entry = terminal[0];
    if (!entry) throw new Error("missing terminal entry");
    expect(entry.command).toBe(PASSING);
    expect(existsSync(entry.cast.path)).toBe(true);
    expect(existsSync(entry.video.path)).toBe(true);
    expect(await sha256(entry.cast.path)).toBe(entry.cast.sha256);
    expect(await sha256(entry.video.path)).toBe(entry.video.sha256);
    expect(bundle.manifest.artifacts.map((artifact) => artifact.path)).toContain(entry.cast.path);
    expect(replayCast(entry.cast.path).output).toContain("wired evidence");
  }, 120_000);

  test("a failing recorded command still produces a cast", async () => {
    const outputRoot = join(mkdtempSync(join(tmpdir(), "terminal-wiring-fail-")), "evidence");
    const bundle = await captureEvidence({
      outputRoot,
      stepId: "step-2",
      runId: "run-2",
      commands: [{ command: FAILING, record: true }],
    });
    expect(bundle.manifest.commands[0]?.exitCode).toBe(3);
    const entry = (bundle.manifest.terminal ?? [])[0];
    if (!entry) throw new Error("missing terminal entry");
    expect(entry.exitCode).toBe(3);
    expect(existsSync(entry.cast.path)).toBe(true);
    expect(replayCast(entry.cast.path).output).toContain("boom");
  }, 120_000);
});

describe("Conductor records a step's commands itself", () => {
  function recordedStep(root: string, command: string, extra: Record<string, unknown> = {}) {
    const base = setup(root);
    const plan = base.conductor.createPlan({
      sessionId: base.session.id,
      title: "recorded",
      goal: "record the demo",
      steps: [
        {
          key: "demo",
          title: "Demo",
          description: "terminal demo",
          acceptance: [{ kind: "command", command, record: true, ...extra }],
        },
      ],
    });
    base.db.query("UPDATE steps SET status = 'verifying' WHERE plan_id = ?").run(plan.id);
    const step = mustExist(getPlanSteps(base.db, plan.id)[0], "step");
    return { base, step };
  }

  test("a recorded command passes on Conductor's own cast, kept in the state folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "terminal-wiring-step-"));
    const { base, step } = recordedStep(root, PASSING);

    expect(await verifyStep(hostFor(base), step)).toBe(true);
    const manifestPath = join(workspaceStateDir(root), "evidence", "steps", step.id, "no-run", "manifest.json");
    const entry = mustExist((readEvidenceManifest(manifestPath).terminal ?? [])[0], "terminal entry");
    expect(replayCast(entry.cast.path).output).toContain("wired evidence");
    expect(existsSync(join(root, ".conductor", "evidence"))).toBe(false);
  }, 120_000);

  test("a manifest the agent planted in the project cannot pass a failing command", async () => {
    const root = mkdtempSync(join(tmpdir(), "terminal-wiring-forged-"));
    const { base, step } = recordedStep(root, FAILING);
    const forged = join(root, ".conductor", "evidence", step.id, "no-run");
    mkdirSync(forged, { recursive: true });
    writeFileSync(
      join(forged, "manifest.json"),
      JSON.stringify({
        version: 1,
        generatedAt: "2026-01-01T00:00:00Z",
        tools: {},
        environment: {},
        commands: [{ command: FAILING, exitCode: 0 }],
        artifacts: [],
        terminal: [{ command: FAILING, exitCode: 0 }],
      }),
    );

    expect(await verifyStep(hostFor(base), step)).toBe(false);
    const failures = audits(base.db, "step.recorded_command_failed", step.id);
    expect(failures[0]?.["reason"]).toContain("exited 3, expected 0");
  }, 120_000);

  test("a recorded command may not run outside the project", async () => {
    const root = mkdtempSync(join(tmpdir(), "terminal-wiring-escape-"));
    const { base, step } = recordedStep(root, PASSING, { cwd: "../.." });

    expect(await verifyStep(hostFor(base), step)).toBe(false);
    const failures = audits(base.db, "step.recorded_command_failed", step.id);
    expect(failures[0]?.["reason"]).toContain("recorded commands could not run");
  }, 120_000);
});

describe("plan finish with a recorded demo", () => {
  test("a recorded final command leaves a cast in the plan evidence", async () => {
    const root = mkdtempSync(join(tmpdir(), "terminal-wiring-plan-"));
    const base = setup(root);
    const plan = base.conductor.createPlan({
      sessionId: base.session.id,
      title: "final demo",
      goal: "record the demo",
      finalCheck: [{ kind: "command", command: PASSING, record: true }],
      steps: [{ key: "s", title: "S", description: "plain", acceptance: [{ kind: "command", command: "true" }] }],
    });
    base.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    base.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);

    await runFinalGates({
      db: base.db,
      config: base.conductor.config,
      now: () => NOW,
      logger: jsonLogger("error"),
      ownerId: "test",
      provenCommits: new Set(),
      ...standInProject,
    });

    const manifestPath = join(workspaceStateDir(root), "evidence", "plans", plan.id, "final", "manifest.json");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = readEvidenceManifest(manifestPath);
    const entry = (manifest.terminal ?? [])[0];
    if (!entry) throw new Error("missing terminal entry");
    expect(await sha256(entry.cast.path)).toBe(entry.cast.sha256);
    expect(await sha256(entry.video.path)).toBe(entry.video.sha256);
    const planRow = checkedRow(
      z.object({ status: z.string(), final_check_status: z.string() }),
      base.db.query("SELECT status, final_check_status FROM plans WHERE id = ?").get(plan.id),
    );
    expect(planRow?.final_check_status).toBe("passed");
    expect(planRow?.status).toBe("done");
  }, 120_000);

  test("a .tape claim without a cast goes back to the agent", async () => {
    const root = mkdtempSync(join(tmpdir(), "terminal-wiring-tape-"));
    writeFileSync(join(root, "demo.tape"), "Type 'echo demo'\n");
    const base = setup(root);
    const plan = base.conductor.createPlan({
      sessionId: base.session.id,
      title: "tape",
      goal: "claim a demo",
      finalCheck: [{ kind: "file", path: "demo.tape", exists: true }],
      steps: [{ key: "s", title: "S", description: "plain", acceptance: [{ kind: "command", command: "true" }] }],
    });
    base.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    base.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);

    await runFinalGates({
      db: base.db,
      config: base.conductor.config,
      now: () => NOW,
      logger: jsonLogger("error"),
      ownerId: "test",
      provenCommits: new Set(),
      ...standInProject,
    });

    const failed = audits(base.db, "plan.final_check_repair_requested", plan.id)[0];
    expect(failed?.["summary"]).toContain("cast that is missing");
    const planRow = checkedRow(
      z.object({ status: z.string() }),
      base.db.query("SELECT status FROM plans WHERE id = ?").get(plan.id),
    );
    expect(planRow?.status).toBe("active");
    const repair = checkedRow(
      z.object({ description: z.string() }),
      base.db.query("SELECT description FROM steps WHERE plan_id = ? AND key = 'final-repair-1'").get(plan.id),
    );
    expect(repair?.description).toContain("cast that is missing");
  });
});
