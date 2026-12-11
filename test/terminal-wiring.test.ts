import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlanSteps, runFinalGates, type VerificationHost, verifyStep } from "#src/capabilities/plans/index.ts";
import { captureEvidence, readEvidenceManifest } from "#src/capabilities/truth/index.ts";
import { replayCast } from "#src/capabilities/visual/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, isRecord, mustExist, row, rows } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonLogger } from "#src/shared/logging.ts";
import { workspaceStateDir } from "#src/shared/state-dir.ts";
import { standInCompliantCheck } from "#test/helpers.ts";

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
    now: NOW,
    runtime: base.runtime,
    runtimes: { [base.runtime.id]: base.runtime },
    logger: jsonLogger("error"),
    changedFiles: () => [],
  };
}

function audits(db: ReturnType<typeof openDatabase>, action: string, entityId: string): Record<string, unknown>[] {
  return rows<{ after_json: string }>(
    db.query("SELECT after_json FROM audit_log WHERE action = ? AND entity_id = ? ORDER BY at").all(action, entityId),
  ).map((entry) => {
    const decoded: unknown = JSON.parse(entry.after_json);
    return isRecord(decoded) ? decoded : {};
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

describe("a step may not claim a cast it does not have", () => {
  test("record: true without a bundle fails verification", async () => {
    const root = mkdtempSync(join(tmpdir(), "terminal-wiring-gap-"));
    const base = setup(root);
    const plan = base.conductor.createPlan({
      sessionId: base.session.id,
      title: "claim",
      goal: "needs a cast",
      steps: [
        {
          key: "demo",
          title: "Demo",
          description: "terminal demo",
          acceptance: [{ kind: "command", command: "true", record: true }],
        },
      ],
    });
    base.db.query("UPDATE steps SET status = 'verifying' WHERE plan_id = ?").run(plan.id);
    const step = getPlanSteps(base.db, plan.id)[0];
    if (!step) throw new Error("missing step");

    expect(await verifyStep(hostFor(base), step)).toBe(false);
    const gaps = audits(base.db, "step.cast_missing", step.id);
    expect(gaps[0]?.["reason"]).toContain("no cast");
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
      now: NOW,
      logger: jsonLogger("error"),
      ownerId: "test",
      checkTarget: standInCompliantCheck,
    });

    const manifestPath = join(workspaceStateDir(root), "evidence", "plans", plan.id, "final", "manifest.json");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = readEvidenceManifest(manifestPath);
    const entry = (manifest.terminal ?? [])[0];
    if (!entry) throw new Error("missing terminal entry");
    expect(await sha256(entry.cast.path)).toBe(entry.cast.sha256);
    expect(await sha256(entry.video.path)).toBe(entry.video.sha256);
    const planRow = row<{ status: string; final_check_status: string }>(
      base.db.query("SELECT status, final_check_status FROM plans WHERE id = ?").get(plan.id),
    );
    expect(planRow?.final_check_status).toBe("passed");
    expect(planRow?.status).toBe("done");
  }, 120_000);

  test("a .tape claim without a cast blocks the plan", async () => {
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
      now: NOW,
      logger: jsonLogger("error"),
      ownerId: "test",
      checkTarget: standInCompliantCheck,
    });

    const failed = audits(base.db, "plan.final_check_failed", plan.id)[0];
    expect(failed?.["summary"]).toContain("cast that is missing");
    const planRow = row<{ status: string }>(base.db.query("SELECT status FROM plans WHERE id = ?").get(plan.id));
    expect(planRow?.status).toBe("blocked");
  });
});
