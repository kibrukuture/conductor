import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatModelSpec,
  inferRole,
  type ModelCatalog,
  type ModelHealth,
  parseModelSpec,
  resolveModel,
  SqliteModelHealth,
} from "#src/capabilities/models/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime, type ModelTarget } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { projectDir } from "#test/helpers.ts";

const PROJECT_ROOT = projectDir();

const CATALOG: ModelCatalog = {
  roles: { plan: ["frontier-1", "frontier-2"], execute: ["deepseek-1", "deepseek-2"], review: [] },
};

class Health implements ModelHealth {
  down = new Set<string>();
  isDown(model: string): boolean {
    return this.down.has(model);
  }
}

class FlakySwitchRuntime extends FakeRuntime {
  failFor = new Set<string>();
  override async switchModel(sessionId: string, spec: ModelTarget): Promise<void> {
    if (this.failFor.has(spec.model)) throw new Error(`model ${spec.model} unavailable`);
    await super.switchModel(sessionId, spec);
  }
}

describe("routing", () => {
  test("a model spec carries its variant", () => {
    expect(parseModelSpec("openai/gpt-6.1-sol#high")).toEqual({ model: "openai/gpt-6.1-sol", variant: "high" });
    expect(parseModelSpec("subq/subq-savant-1.4")).toEqual({ model: "subq/subq-savant-1.4" });
    const object = { model: "m", provider: "p", variant: "max" };
    expect(parseModelSpec(object)).toBe(object);
    expect(formatModelSpec({ model: "m", variant: "low" })).toBe("m#low");
  });

  test("resolveModel keeps the variant of the chosen candidate", () => {
    const catalog: ModelCatalog = { roles: { plan: ["frontier/a#high"], execute: [], review: [] } };
    const resolved = resolveModel(catalog, "plan", new Health(), 0);
    expect(resolved.model).toBe("frontier/a");
    expect(resolved.spec).toEqual({ model: "frontier/a", variant: "high" });
  });

  test("role inference", () => {
    expect(inferRole({ key: "approach", title: "Write the approach" })).toBe("plan");
    expect(inferRole({ key: "research", title: "research storage" })).toBe("plan");
    expect(inferRole({ key: "store", title: "SQLite store" })).toBe("execute");
  });

  test("a requested model wins when healthy", () => {
    const result = resolveModel(CATALOG, "execute", new Health(), 0, "deepseek-2");
    expect(result.model).toBe("deepseek-2");
  });

  test("a down model is skipped for the next healthy candidate", () => {
    const health = new Health();
    health.down.add("deepseek-1");
    const result = resolveModel(CATALOG, "execute", health, 0);
    expect(result.model).toBe("deepseek-2");
    expect(result.skippedModels).toEqual(["deepseek-1"]);
  });

  test("a requested but down model falls through to the role list", () => {
    const health = new Health();
    health.down.add("deepseek-2");
    const result = resolveModel(CATALOG, "execute", health, 0, "deepseek-2");
    expect(result.model).toBe("deepseek-1");
    expect(result.skippedModels).toEqual(["deepseek-2"]);
  });

  test("everything down resolves to null", () => {
    const health = new Health();
    for (const model of ["deepseek-1", "deepseek-2"]) health.down.add(model);
    expect(resolveModel(CATALOG, "execute", health, 0).model).toBeNull();
  });

  test("an empty role list resolves to null", () => {
    expect(resolveModel(CATALOG, "review", new Health(), 0).model).toBeNull();
  });
});

describe("model health", () => {
  test("a failure cools the model down and the cooldown expires", () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_000_000);
    const conductor = new Conductor({
      db,
      clock,
      runtime: new FakeRuntime(),
      ownerId: "h",
      workspaceRoot: PROJECT_ROOT,
      config: { ...DEFAULT_CONFIG, models: { ...DEFAULT_CONFIG.models, cooldownMs: 60_000 } },
    });
    const health = new SqliteModelHealth(db);
    expect(health.isDown("m1", clock.now())).toBe(false);
    conductor.recordModelFailure("m1", clock.now());
    expect(health.isDown("m1", clock.now())).toBe(true);
    expect(health.isDown("m1", clock.now() + 60_001)).toBe(false);
    conductor.recordModelSuccess("m1", clock.now());
    expect(health.isDown("m1", clock.now())).toBe(false);
    const row = mustExistRow(
      rowOf<{ failures: number }>(db.query("SELECT failures FROM model_health WHERE model = 'm1'").get()),
      "row",
    );
    expect(row.failures).toBe(0);
  });
});

describe("dispatch with a catalog", () => {
  function setup() {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-routing-"));
    const runtime = new FlakySwitchRuntime({ now: () => clock.now() });
    runtime.addSession("rt-1", "ws");
    const conductor = new Conductor({
      db,
      clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: root,
      config: {
        ...DEFAULT_CONFIG,
        models: {
          roles: { plan: ["frontier-1"], execute: ["down-model", "up-model"], review: [] },
          cooldownMs: 300_000,
          prices: {},
        },
      },
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "r", rootPath: root }),
      "conductor.registerWorkspace({ name:  r , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "tester");
    return { db, clock, runtime, conductor, session };
  }

  test("a failing model falls back to the next and is cooled down", async () => {
    const ctx = setup();
    ctx.runtime.failFor.add("down-model");
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await ctx.conductor.tick();
    expect(ctx.runtime.modelSwitches.map((s) => s.model)).toEqual(["up-model"]);
    const actions = rowsOf<{
      action: string;
    }>(ctx.db.query("SELECT action FROM audit_log WHERE action LIKE 'session.model_%'").all()).map((a) => a.action);
    expect(actions).toContain("session.model_failed");
    expect(actions).toContain("session.model_selected");
    const health = new SqliteModelHealth(ctx.db);
    expect(health.isDown("down-model", ctx.clock.now())).toBe(true);
  });

  test("a plan-role step uses the plan catalog", async () => {
    const ctx = setup();
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "research", title: "research it", description: "d", acceptance: [] }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await ctx.conductor.tick();
    expect(ctx.runtime.modelSwitches.map((s) => s.model)).toEqual(["frontier-1"]);
  });

  test("no catalog keeps the step model behavior", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1);
    const runtime = new FlakySwitchRuntime();
    runtime.addSession("rt", "ws");
    const conductor = new Conductor({ db, clock, runtime, ownerId: "d", workspaceRoot: PROJECT_ROOT });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "n", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  n , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
    conductor.attachSession(session.id, "t");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [], model: "explicit-model" }],
    });
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "t");
    await conductor.tick();
    expect(runtime.modelSwitches.map((s) => s.model)).toEqual(["explicit-model"]);
  });
});
