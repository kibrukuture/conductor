import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { runAcceptance } from "#src/agent/verify.ts";
import { getPlanSteps, runFinalGates, type VerificationHost, verifyStep } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { asRecord, FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonLogger } from "#src/shared/logging.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";
import { workspaceStateDir } from "#src/shared/state-dir.ts";
import { standInProject } from "#test/conductor-fixture.ts";

const NOW = 1_700_000_000_000;

async function paint(path: string, color: string): Promise<void> {
  await sharp({ create: { width: 64, height: 48, channels: 3, background: color } })
    .png()
    .toFile(path);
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

function hostFor(
  base: { db: ReturnType<typeof openDatabase>; conductor: Conductor; runtime: FakeRuntime },
  renderSurface?: VerificationHost["renderSurface"],
): VerificationHost {
  return {
    db: base.db,
    config: base.conductor.config,
    now: () => NOW,
    runtime: base.runtime,
    runtimes: { [base.runtime.id]: base.runtime },
    logger: jsonLogger("error"),
    changedFiles: () => [],
    ...standInProject,
    ...(renderSurface ? { renderSurface } : {}),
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

describe("baseline diffs from acceptance", () => {
  let root: string;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "visual-wiring-baseline-"));
    await paint(join(root, "baseline.png"), "#d32f2f");
    await paint(join(root, "same.png"), "#d32f2f");
    await paint(join(root, "changed.png"), "#1565c0");
  });

  test("an artifact matching its baseline passes", async () => {
    const result = await runAcceptance(
      [{ kind: "artifact", path: "same.png", minBytes: 50, baseline: "baseline.png" }],
      { workspaceRoot: root },
    );
    expect(result.hasPassed).toBe(true);
  });

  test("an artifact that drifts from its baseline fails with a diff", async () => {
    const result = await runAcceptance(
      [{ kind: "artifact", path: "changed.png", minBytes: 50, baseline: "baseline.png" }],
      { workspaceRoot: root },
    );
    expect(result.hasPassed).toBe(false);
    expect(result.failureSummary).toContain("visual regression");
    expect(existsSync(join(root, "changed.png.diff.png"))).toBe(true);
  });

  test("a missing baseline is reported, not ignored", async () => {
    const result = await runAcceptance([{ kind: "artifact", path: "same.png", minBytes: 50, baseline: "absent.png" }], {
      workspaceRoot: root,
    });
    expect(result.hasPassed).toBe(false);
    expect(result.failureSummary).toContain("baseline absent.png does not exist");
  });
});

describe("failure frames from verifyStep", () => {
  test("a failing UI step leaves before and after frames", async () => {
    const root = mkdtempSync(join(tmpdir(), "visual-wiring-frames-"));
    const base = setup(root);
    const plan = base.conductor.createPlan({
      sessionId: base.session.id,
      title: "ui",
      goal: "frame a failure",
      steps: [
        {
          key: "surface",
          title: "Surface",
          description: "Render the UI dashboard",
          acceptance: [{ kind: "command", command: "exit 1" }],
        },
      ],
    });
    base.db.query("UPDATE steps SET status = 'verifying' WHERE plan_id = ?").run(plan.id);
    const step = getPlanSteps(base.db, plan.id)[0];
    if (!step) throw new Error("missing step");
    const host = hostFor(base, () => ({ html: "<html><body><h1>surface</h1></body></html>" }));

    expect(await verifyStep(host, step)).toBe(false);

    const frames = audits(base.db, "step.failure_frames", step.id)[0];
    expect(frames).toBeDefined();
    const before = typeof frames?.["before"] === "string" ? frames["before"] : "";
    const after = typeof frames?.["after"] === "string" ? frames["after"] : "";
    expect(existsSync(before)).toBe(true);
    expect(existsSync(after)).toBe(true);
    expect(before).toContain("before");
    expect(after).toContain("after");
  }, 60_000);

  test("a broken renderer falls back to the manual proof instead of failing the step", async () => {
    const root = mkdtempSync(join(tmpdir(), "visual-wiring-fallback-"));
    const base = setup(root);
    const plan = base.conductor.createPlan({
      sessionId: base.session.id,
      title: "fallback",
      goal: "renderer is optional",
      steps: [
        { key: "plain", title: "Plain", description: "No render", acceptance: [{ kind: "command", command: "true" }] },
      ],
    });
    base.db.query("UPDATE steps SET status = 'verifying' WHERE plan_id = ?").run(plan.id);
    const step = getPlanSteps(base.db, plan.id)[0];
    if (!step) throw new Error("missing step");
    const host = hostFor(base, () => {
      throw new Error("no display");
    });

    expect(await verifyStep(host, step)).toBe(true);
    expect(audits(base.db, "step.failure_frames", step.id)).toHaveLength(0);
  }, 60_000);
});

describe("completion video from plan finish", () => {
  test("image artifacts become a clip when the final gate passes", async () => {
    const root = mkdtempSync(join(tmpdir(), "visual-wiring-video-"));
    mkdirSync(join(root, "shots"), { recursive: true });
    await paint(join(root, "shots/a.png"), "#d32f2f");
    await paint(join(root, "shots/b.png"), "#1565c0");
    const base = setup(root);
    const plan = base.conductor.createPlan({
      sessionId: base.session.id,
      title: "visual",
      goal: "record the finish",
      finalCheck: [{ kind: "command", command: "true" }],
      steps: [
        {
          key: "a",
          title: "A",
          description: "first",
          acceptance: [{ kind: "artifact", path: "shots/a.png", minBytes: 50 }],
        },
        {
          key: "b",
          title: "B",
          description: "second",
          acceptance: [{ kind: "artifact", path: "shots/b.png", minBytes: 50 }],
        },
      ],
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

    const videoPath = join(workspaceStateDir(root), "videos", `${plan.id}.mp4`);
    expect(existsSync(videoPath)).toBe(true);
    const recorded = audits(base.db, "plan.video_recorded", plan.id)[0];
    expect(recorded?.["path"]).toBe(videoPath);
    expect(typeof recorded?.["durationMs"]).toBe("number");
    const planRow = checkedRow(
      z.object({ status: z.string() }),
      base.db.query("SELECT status FROM plans WHERE id = ?").get(plan.id),
    );
    expect(planRow?.status).toBe("done");
  }, 60_000);

  test("without image artifacts the plan still closes on its manual proof", async () => {
    const root = mkdtempSync(join(tmpdir(), "visual-wiring-novideo-"));
    const base = setup(root);
    const plan = base.conductor.createPlan({
      sessionId: base.session.id,
      title: "plain",
      goal: "no frames",
      finalCheck: [{ kind: "command", command: "true" }],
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

    expect(existsSync(join(workspaceStateDir(root), "videos", `${plan.id}.mp4`))).toBe(false);
    const skippedModels = audits(base.db, "plan.video_skipped", plan.id)[0];
    expect(skippedModels?.["reason"]).toBe("fewer than two image artifacts");
    const planRow = checkedRow(
      z.object({ status: z.string() }),
      base.db.query("SELECT status FROM plans WHERE id = ?").get(plan.id),
    );
    expect(planRow?.status).toBe("done");
  });
});
