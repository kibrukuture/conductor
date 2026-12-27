import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { RecordingTracer } from "#test/recording-tracer.ts";

describe("conductor spans", () => {
  test("a dispatched and verified step produces dispatch and verify spans", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-trace-"));
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt-1", "ws");
    const tracer = new RecordingTracer();
    const conductor = new Conductor({
      db,
      clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: root,
      tracer,
      config: { ...DEFAULT_CONFIG },
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "t", rootPath: root }),
      "conductor.registerWorkspace({ name:  t , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "tester");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    conductor.submitPlan(plan.id);
    await conductor.tick();
    await conductor.tick();

    const spans = tracer.spans;
    const dispatch = mustExist(
      spans.find((s) => s.name === "conductor.dispatch"),
      "spans.find((s) => s.name ===  conductor.dispatch )",
    );
    const verify = mustExist(
      spans.find((s) => s.name === "conductor.verify"),
      "spans.find((s) => s.name ===  conductor.verify )",
    );
    expect(dispatch).toBeDefined();
    expect(verify).toBeDefined();
    expect(dispatch.attributes["planId"]).toBe(plan.id);
    expect(dispatch.attributes["stepKey"]).toBe("s1");
    expect(dispatch.status).toBe("ok");
    expect(dispatch.attributes["runId"]).toBeTruthy();
    expect(verify.attributes["runId"]).toBe(dispatch.attributes["runId"]);
    expect(verify.status).toBe("ok");
  });
});
