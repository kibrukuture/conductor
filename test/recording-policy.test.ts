import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  ensureRecordingEvidence,
  recordingArtifactPath,
  recordingGap,
  touchesRecordingSession,
} from "#src/capabilities/plans/application/evidence/step-evidence.ts";
import { getPlanSteps, type VerificationHost, verifyStep } from "#src/capabilities/plans/index.ts";
import {
  auditRecordingBundle,
  captureScreenshot,
  recordCompletionVideo,
  writeRecordingBundle,
} from "#src/capabilities/visual/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { asRecord, FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonLogger } from "#src/shared/logging.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { standInCompliantCheck } from "#test/conductor-fixture.ts";

const NOW = 1_700_000_000_000;

function setup(root: string, config: ConductorConfig = DEFAULT_CONFIG) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(NOW);
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({ db, clock, runtime, ownerId: "daemon", workspaceRoot: root, config });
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
    checkTarget: standInCompliantCheck,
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

async function completeBundle(dir: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const start = await captureScreenshot({
    html: '<html><body style="background:#1565c0"><h1 style="color:#ffffff">session</h1></body></html>',
    outputPath: join(dir, "start.png"),
    viewport: { width: 320, height: 240 },
  });
  const end = await captureScreenshot({
    html: '<html><body style="background:#2e7d32"><h1 style="color:#ffffff">done</h1></body></html>',
    outputPath: join(dir, "end.png"),
    viewport: { width: 320, height: 240 },
  });
  const video = await recordCompletionVideo({
    frames: [start.path, end.path],
    outputPath: join(dir, "session.mp4"),
    fps: 2,
    minSeconds: 1,
    maxSeconds: 1,
  });
  const actions = join(dir, "actions.json");
  writeFileSync(actions, JSON.stringify({ actions: [{ action: "goto", detail: "/", at: 0 }] }));
  writeRecordingBundle({
    dir,
    video: { path: video.path, durationMs: video.durationMs },
    actions,
    screenshots: [start.path],
    deterministic: { hasPassed: true, command: "bun test test/recording-policy.test.ts" },
  });
  return join(dir, "recording.json");
}

function bundleStep(key: string): { key: string; title: string; description: string; acceptance_json: string } {
  return {
    key,
    title: "Browser session",
    description: "browser session dogfood",
    acceptance_json: JSON.stringify([
      { kind: "command", command: "true" },
      { kind: "artifact", path: recordingArtifactPath(key), mediaType: "application/json", minBytes: 64 },
    ]),
  };
}

describe("the plan adds the recording artifact only to session steps", () => {
  test("a browser or computer session gains the bundle, a plain step does not", () => {
    const command = [{ kind: "command" as const, command: "true" }];
    const steps = ensureRecordingEvidence(
      [
        { key: "session", title: "Browser session", description: "browser dogfood", acceptance: command },
        { key: "plain", title: "Tighten the parser", description: "smaller loop", acceptance: command },
      ],
      true,
    );
    expect(touchesRecordingSession({ title: "Browser session", description: "browser dogfood" })).toBe(true);
    expect(touchesRecordingSession({ title: "Tighten the parser", description: "smaller loop" })).toBe(false);
    const acceptance = steps[0]?.acceptance ?? [];
    expect(acceptance.some((criterion) => asRecord(criterion)?.["kind"] === "artifact")).toBe(true);
    expect(steps[1]?.acceptance).toEqual(command);
  });
});

describe("the bundle audit", () => {
  test("a complete bundle has no gap", async () => {
    const root = mkdtempSync(join(tmpdir(), "recording-pass-"));
    const bundle = await completeBundle(join(root, ".conductor", "recordings", "session"));
    expect(existsSync(bundle)).toBe(true);
    expect(auditRecordingBundle(bundle)).toEqual([]);
    expect(recordingGap(bundleStep("session"), root)).toBeNull();
  }, 60_000);

  test("a missing bundle is named", () => {
    const root = mkdtempSync(join(tmpdir(), "recording-missing-"));
    expect(recordingGap(bundleStep("session"), root)).toContain("recording bundle is missing");
  });

  test("a missing video, action log or screenshot is a capture error", async () => {
    const root = mkdtempSync(join(tmpdir(), "recording-parts-"));
    const dir = join(root, ".conductor", "recordings", "session");
    const bundlePath = await completeBundle(dir);
    const bundle: unknown = JSON.parse(await Bun.file(bundlePath).text());
    expect(asRecord(bundle)).not.toBeNull();
    const bundleRecord = asRecord(bundle);
    if (!bundleRecord) return;

    const withoutVideo = { ...bundleRecord, video: null };
    writeFileSync(bundlePath, JSON.stringify(withoutVideo));
    expect(recordingGap(bundleStep("session"), root)).toContain("video");

    const withoutActions = { ...bundleRecord, video: bundleRecord["video"], actions: null };
    writeFileSync(bundlePath, JSON.stringify(withoutActions));
    expect(recordingGap(bundleStep("session"), root)).toContain("action log");

    const withoutShots = { ...bundleRecord, actions: bundleRecord["actions"], screenshots: [] };
    writeFileSync(bundlePath, JSON.stringify(withoutShots));
    expect(recordingGap(bundleStep("session"), root)).toContain("screenshots are missing");
  }, 60_000);

  test("a failed deterministic result or a tampered file is refused", async () => {
    const root = mkdtempSync(join(tmpdir(), "recording-tamper-"));
    const dir = join(root, ".conductor", "recordings", "session");
    const bundlePath = await completeBundle(dir);
    const bundle: unknown = JSON.parse(await Bun.file(bundlePath).text());
    const bundleRecord = asRecord(bundle);
    if (!bundleRecord) return;

    writeFileSync(
      bundlePath,
      JSON.stringify({ ...bundleRecord, deterministic: { hasPassed: false, command: "bun test" } }),
    );
    expect(recordingGap(bundleStep("session"), root)).toContain("deterministic result did not pass");

    writeFileSync(bundlePath, JSON.stringify(bundle));
    writeFileSync(join(dir, "start.png"), "not the same bytes");
    expect(recordingGap(bundleStep("session"), root)).toContain("hash does not match");
  }, 60_000);
});

describe("verification refuses a step without the recording", () => {
  test("a passing acceptance still fails until the bundle is complete", async () => {
    const root = mkdtempSync(join(tmpdir(), "recording-verify-"));
    const base = setup(root);
    const plan = base.conductor.createPlan({
      sessionId: base.session.id,
      title: "p",
      goal: "g",
      steps: [
        {
          key: "session",
          title: "Browser session",
          description: "browser dogfood",
          acceptance: [{ kind: "command", command: "true" }],
        },
      ],
    });
    mkdirSync(join(root, ".conductor", "recordings", "session"), { recursive: true });
    writeFileSync(
      join(root, ".conductor", "recordings", "session", "recording.json"),
      JSON.stringify({ note: "incomplete recording bundle ".repeat(8) }),
    );
    base.db.query("UPDATE steps SET status = 'verifying' WHERE plan_id = ?").run(plan.id);
    const step = mustExist(getPlanSteps(base.db, plan.id)[0], "step");
    expect(await verifyStep(hostFor(base), step)).toBe(false);
    expect(audits(base.db, "step.recording_missing", step.id)[0]?.["reason"]).toContain("video");

    await completeBundle(join(root, ".conductor", "recordings", "session"));
    base.db.query("UPDATE steps SET status = 'verifying' WHERE id = ?").run(step.id);
    const fresh = mustExist(getPlanSteps(base.db, plan.id)[0], "step");
    expect(await verifyStep(hostFor(base), fresh)).toBe(true);
  }, 120_000);
});
