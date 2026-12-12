import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  DOGFOOD_DIR,
  dogfoodArtifactPath,
  dogfoodGap,
  dogfoodSurfaces,
  ensureDogfoodEvidence,
} from "#src/capabilities/plans/application/evidence/dogfood-evidence.ts";
import { composeForStep } from "#src/capabilities/plans/application/prompt-composition.ts";
import { getPlanSteps, type VerificationHost, verifyStep } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { asRecord, FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonLogger } from "#src/shared/logging.ts";
import { checkedRow, checkedRows, idRowSchema } from "#src/shared/schema.ts";
import { standInCompliantCheck } from "#test/conductor-fixture.ts";

const NOW = 1_700_000_000_000;

const STRONG: ConductorConfig = {
  ...DEFAULT_CONFIG,
  policy: { ...DEFAULT_CONFIG.policy, requireDogfood: true },
};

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

describe("surface detection", () => {
  test("each user surface is recognised", () => {
    expect(dogfoodSurfaces({ title: "Add the HTTP endpoint", description: "route" })).toEqual(["http"]);
    expect(dogfoodSurfaces({ title: "Add a CLI command", description: "plan lint" })).toEqual(["cli"]);
    expect(dogfoodSurfaces({ title: "Expose an MCP tool", description: "tools/call" })).toEqual(["mcp"]);
    expect(dogfoodSurfaces({ title: "Build the UI screen", description: "layout" })).toEqual(["ui"]);
    expect(dogfoodSurfaces({ title: "Handle the error path", description: "bad input" })).toEqual(["error"]);
  });

  test("ordinary logic names no surface", () => {
    expect(dogfoodSurfaces({ title: "Tighten the parser", description: "smaller loop" })).toEqual([]);
  });
});

describe("the artifact is added only to triggered steps", () => {
  test("a triggered step gains the record criterion, a plain step does not", () => {
    const steps = ensureDogfoodEvidence(
      [
        { key: "http", title: "HTTP", description: "Add the HTTP endpoint", acceptance: [] },
        { key: "plain", title: "Plain", description: "Tighten the parser", acceptance: [] },
      ],
      true,
    );
    const http = steps[0];
    const plain = steps[1];
    const artifacts = (http?.acceptance ?? []).filter(
      (entry) => asRecord(entry)?.["kind"] === "artifact" && asRecord(entry)?.["path"] === dogfoodArtifactPath("http"),
    );
    expect(artifacts).toHaveLength(1);
    expect(plain?.acceptance ?? []).toHaveLength(0);
  });

  test("an existing record criterion is not duplicated", () => {
    const once = ensureDogfoodEvidence(
      [{ key: "http", title: "HTTP", description: "Add the HTTP endpoint", acceptance: [] }],
      true,
    );
    const twice = ensureDogfoodEvidence(once, true);
    expect(twice[0]?.acceptance?.length).toBe(1);
  });

  test("plan creation applies the policy only when it is on", () => {
    const root = mkdtempSync(join(tmpdir(), "dogfood-create-"));
    const off = setup(root);
    const plainPlan = off.conductor.createPlan({
      sessionId: off.session.id,
      title: "off",
      goal: "g",
      steps: [{ key: "http", title: "HTTP", description: "Add the HTTP endpoint", acceptance: [] }],
    });
    expect(getPlanSteps(off.db, plainPlan.id)[0]?.acceptance_json).not.toContain(DOGFOOD_DIR);

    const on = setup(mkdtempSync(join(tmpdir(), "dogfood-create-on-")), STRONG);
    const gated = on.conductor.createPlan({
      sessionId: on.session.id,
      title: "on",
      goal: "g",
      steps: [{ key: "http", title: "HTTP", description: "Add the HTTP endpoint", acceptance: [] }],
    });
    expect(getPlanSteps(on.db, gated.id)[0]?.acceptance_json).toContain(dogfoodArtifactPath("http"));
  });
});

describe("the record is read, not trusted", () => {
  const step = {
    key: "http",
    title: "HTTP",
    description: "Add the HTTP endpoint",
    acceptance_json: JSON.stringify([
      { kind: "artifact", path: dogfoodArtifactPath("http"), mediaType: "application/json", minBytes: 16 },
    ]),
  };

  test("a missing record is named", () => {
    const root = mkdtempSync(join(tmpdir(), "dogfood-missing-"));
    expect(dogfoodGap(step, root)).toContain("missing");
  });

  test("a partial record names the uncovered surface", () => {
    const root = mkdtempSync(join(tmpdir(), "dogfood-partial-"));
    mkdirSync(join(root, DOGFOOD_DIR), { recursive: true });
    writeFileSync(join(root, dogfoodArtifactPath("http")), JSON.stringify({ step: "http", surfaces: {} }));
    expect(dogfoodGap(step, root)).toContain("does not cover: http");
  });

  test("a complete record passes and malformed JSON is reported", () => {
    const root = mkdtempSync(join(tmpdir(), "dogfood-complete-"));
    mkdirSync(join(root, DOGFOOD_DIR), { recursive: true });
    writeFileSync(
      join(root, dogfoodArtifactPath("http")),
      JSON.stringify({ step: "http", surfaces: { http: { call: "curl /plans", observed: "200 with 2 plans" } } }),
    );
    expect(dogfoodGap(step, root)).toBeNull();
    writeFileSync(join(root, dogfoodArtifactPath("http")), "{not json");
    expect(dogfoodGap(step, root)).toContain("not JSON");
  });

  test("a step without the criterion is not enforced", () => {
    const root = mkdtempSync(join(tmpdir(), "dogfood-untouched-"));
    expect(dogfoodGap({ ...step, acceptance_json: "[]" }, root)).toBeNull();
  });
});

describe("the prompt enumerates the surfaces", () => {
  test("a triggered step carries the dogfood block", () => {
    const base = setup(mkdtempSync(join(tmpdir(), "dogfood-prompt-")), STRONG);
    const plan = base.conductor.createPlan({
      sessionId: base.session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "http", title: "HTTP", description: "Add the HTTP endpoint", acceptance: [] }],
    });
    const step = mustExist(getPlanSteps(base.db, plan.id)[0], "step");
    const prompt = composeForStep(
      { db: base.db, config: base.conductor.config, skills: [], now: () => NOW },
      step,
      plan,
    );
    expect(prompt.text).toContain("## Dogfood");
    expect(prompt.text).toContain("http");
    expect(prompt.text).toContain(dogfoodArtifactPath("http"));
  });
});

describe("verification requires the exercised surfaces", () => {
  test("a partial record fails the step, a complete one passes", async () => {
    const root = mkdtempSync(join(tmpdir(), "dogfood-verify-"));
    const base = setup(root, STRONG);
    const plan = base.conductor.createPlan({
      sessionId: base.session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "http", title: "HTTP", description: "Add the HTTP endpoint", acceptance: [] }],
    });
    base.db.query("UPDATE steps SET status = 'verifying' WHERE plan_id = ?").run(plan.id);
    const step = mustExist(getPlanSteps(base.db, plan.id)[0], "step");
    mkdirSync(join(root, DOGFOOD_DIR), { recursive: true });
    writeFileSync(
      join(root, dogfoodArtifactPath("http")),
      JSON.stringify({ step: "http", note: "partial record ".repeat(8), surfaces: {} }),
    );

    expect(await verifyStep(hostFor(base), step)).toBe(false);
    expect(audits(base.db, "step.dogfood_missing", step.id)[0]?.["reason"]).toContain("does not cover");

    writeFileSync(
      join(root, dogfoodArtifactPath("http")),
      JSON.stringify({ step: "http", surfaces: { http: { call: "curl /plans", observed: "200" } } }),
    );
    base.db.query("UPDATE steps SET status = 'verifying' WHERE id = ?").run(step.id);
    const retried = mustExist(
      checkedRow(idRowSchema, base.db.query("SELECT id FROM steps WHERE id = ?").get(step.id)),
      "step",
    );
    const fresh = mustExist(
      getPlanSteps(base.db, plan.id).find((entry) => entry.id === retried.id),
      "step",
    );
    expect(await verifyStep(hostFor(base), fresh)).toBe(true);
  }, 60_000);
});
