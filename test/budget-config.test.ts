import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDayBudget } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { loadConfig, persistBudgetLimits } from "#src/shared/config.ts";
import { asRecord, ConductorError, FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { numberIn, recordIn } from "#test/checked-reads.ts";

const NOW = 1_700_000_000_000;
const NEXT_DAY = NOW + 24 * 60 * 60_000;

function readRecord(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  const parsedRecord = asRecord(parsed);
  if (!parsedRecord) throw new Error("config is not an object");
  return parsedRecord;
}

function approvalIdOf(error: unknown): string {
  if (!(error instanceof ConductorError) || !asRecord(error.details)) throw error;
  const id = asRecord(error.details)?.["approvalId"];
  if (typeof id !== "string") throw new Error("approval error has no id");
  return id;
}

describe("day budget durability", () => {
  test("the day budget uses the day limits, not the workspace fallback", () => {
    const db = openDatabase(":memory:");
    const config = loadConfig();
    expect(config.budgets.day?.maxAttempts).toBe(1000);
    const row = ensureDayBudget(db, config, NOW, "ws-1");
    expect(row.max_attempts).toBe(1000);
    expect(row.max_attempts).not.toBe(40);
  });

  test("an existing day row with the old 40 cap is aligned to the configured day cap", () => {
    const db = openDatabase(":memory:");
    const config = loadConfig();
    const period = new Date(NOW).toISOString().slice(0, 10);
    db.query(
      `INSERT INTO budgets (id, scope, scope_id, period, max_attempts, used_attempts, created_at, updated_at)
       VALUES ('old-row', 'day', 'ws-1', ?, 40, 39, ?, ?)`,
    ).run(period, NOW, NOW);
    const row = ensureDayBudget(db, config, NOW, "ws-1");
    expect(row.max_attempts).toBe(1000);
    expect(row.used_attempts).toBe(39);
  });

  test("raising the day budget writes the config so tomorrow inherits it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "budget-config-"));
    const configPath = join(dir, "conductor.json");
    writeFileSync(configPath, JSON.stringify({ models: { cooldownMs: 1234 } }));

    const db = openDatabase(":memory:");
    const clock = new FixedClock(NOW);
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt-1", "ws");
    const conductor = new Conductor({
      db,
      clock,
      runtime,
      ownerId: "daemon",
      workspaceRoot: dir,
      config: loadConfig(configPath),
      configPath,
    });
    const workspace = mustExist(conductor.registerWorkspace({ name: "w", rootPath: dir }), "workspace");
    conductor.ensureDayBudget(workspace.id, NOW);

    const request = {
      scope: "day" as const,
      attempts: 150,
      reason: "the day cap must survive the next period",
    };
    let approvalId = "";
    try {
      conductor.setBudget(request);
    } catch (error) {
      approvalId = approvalIdOf(error);
    }
    const decided = await conductor.decide(approvalId, "approved", "tester");
    const token = mustExist(decided.token, "approval token");
    const updated = conductor.setBudget({ ...request, approvalToken: token });
    expect(updated.max_attempts).toBe(150);

    const written = readRecord(configPath);
    expect(numberIn(recordIn(written, "models"), "cooldownMs")).toBe(1234);
    expect(numberIn(recordIn(recordIn(written, "budgets"), "day"), "maxAttempts")).toBe(150);

    const reloaded = loadConfig(configPath);
    const tomorrow = ensureDayBudget(db, reloaded, NEXT_DAY, workspace.id);
    expect(tomorrow.max_attempts).toBe(150);
  });

  test("persistBudgetLimits keeps every other config key", () => {
    const dir = mkdtempSync(join(tmpdir(), "budget-merge-"));
    const path = join(dir, "conductor.json");
    writeFileSync(path, JSON.stringify({ models: { cooldownMs: 9 }, budgets: { workspace: { maxAttempts: 7 } } }));
    persistBudgetLimits(path, "day", { maxAttempts: 33 });
    const parsed = readRecord(path);
    expect(numberIn(recordIn(parsed, "models"), "cooldownMs")).toBe(9);
    expect(numberIn(recordIn(recordIn(parsed, "budgets"), "workspace"), "maxAttempts")).toBe(7);
    expect(numberIn(recordIn(recordIn(parsed, "budgets"), "day"), "maxAttempts")).toBe(33);
  });
});
