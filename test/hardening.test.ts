import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Conductor } from "#src/engine/service.ts";
import { recordOf } from "#src/runtime/payloads.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { createRotatingLogger, RotatingFileWriter } from "#src/shared/logging.ts";
import { textIn } from "#test/helpers.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "conductor-logs-"));
}

function everyLineIsJson(path: string): boolean {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .every((line) => {
      JSON.parse(line);
      return true;
    });
}

describe("rotating logs", () => {
  test("rotates at the size limit and keeps N archives", () => {
    const dir = tempDir();
    const path = join(dir, "conductor.log");
    const writer = new RotatingFileWriter(path, { maxBytes: 300, keep: 2 });
    for (let i = 0; i < 30; i++) writer.write(`${JSON.stringify({ i, pad: "x".repeat(40) })}\n`);

    expect(existsSync(path)).toBe(true);
    expect(existsSync(`${path}.1`)).toBe(true);
    expect(existsSync(`${path}.2`)).toBe(true);
    expect(existsSync(`${path}.3`)).toBe(false);
    for (const file of readdirSync(dir)) expect(everyLineIsJson(join(dir, file))).toBe(true);
  });

  test("a line larger than the limit still lands in one file", () => {
    const dir = tempDir();
    const path = join(dir, "big.log");
    const writer = new RotatingFileWriter(path, { maxBytes: 10, keep: 1 });
    writer.write(`${"y".repeat(100)}\n`);
    expect(readFileSync(path, "utf8").length).toBe(101);
  });

  test("the logger writes valid JSON with level and message", () => {
    const dir = tempDir();
    const path = join(dir, "logger.log");
    const logger = createRotatingLogger(path, { maxBytes: 1024, keep: 1 });
    logger.info("started", { daemon: "d1" });
    logger.warn("slow");
    logger.error("broke", { code: "E1" });
    const lines = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line));
    expect(lines.map((line) => textIn(recordOf(line), "level"))).toEqual(["info", "warn", "error"]);
    expect(textIn(recordOf(mustExist(lines[0], "line")), "msg")).toBe("started");
    expect(textIn(recordOf(mustExist(lines[2], "line")), "code")).toBe("E1");
  });
});

describe("disk guard", () => {
  function setup(minFreeBytes: number) {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = tempDir();
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt-1", "ws");
    const conductor = new Conductor({
      db,
      clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: root,
      config: { ...DEFAULT_CONFIG, daemon: { ...DEFAULT_CONFIG.daemon, minFreeBytes } },
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "d", rootPath: root }),
      "conductor.registerWorkspace({ name:  d , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "tester");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    const submitted = conductor.submitPlan(plan.id);
    return { db, clock, conductor, plan, submitted };
  }

  test("an impossible free-space threshold blocks dispatch and audits once", async () => {
    const ctx = setup(Number.MAX_SAFE_INTEGER);
    await ctx.conductor.decide(mustExist(ctx.submitted.approval, "ctx.submitted.approval").id, "approved", "tester");
    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
    expect(mustExistRow(rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM runs").get()), "row").n).toBe(0);
    const audits = rowsOf<{
      after_json: string;
    }>(ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'daemon.disk_low'").all());
    expect(audits.length).toBe(1);
    // Within the same minute it is not audited again.
    await ctx.conductor.dispatchReadySteps();
    expect(
      mustExistRow(
        rowOf<{ n: number }>(
          ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'daemon.disk_low'").get(),
        ),
        "row",
      ).n,
    ).toBe(1);
  });

  test("a zero threshold allows dispatch", async () => {
    const ctx = setup(0);
    await ctx.conductor.decide(mustExist(ctx.submitted.approval, "ctx.submitted.approval").id, "approved", "tester");
    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
  });
});
