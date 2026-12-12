import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist as mustExistRow } from "#src/shared/core.ts";
import { checkedRow, checkedRows, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { decoded, jsonRecord, textIn } from "#test/checked-reads.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

function setup(strategy: "runtime" | "local", nativeCompaction = false) {
  const ctx = makeCtx({ attach: true });
  ctx.runtime.nativeCompaction = nativeCompaction;
  const conductor = new Conductor({
    db: ctx.db,
    clock: ctx.clock,
    runtime: ctx.runtime,
    ownerId: "daemon-a",
    workspaceRoot: ctx.root,
    config: {
      ...DEFAULT_CONFIG,
      compaction: { ...DEFAULT_CONFIG.compaction, enabled: true, pressureRatio: 0.8, keepRecentItems: 2, strategy },
    } satisfies ConductorConfig,
  });
  const plan = conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "strategy",
    goal: "g",
    steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
  });
  return { ctx, conductor, plan };
}

async function underPressure(ctx: TestCtx, conductor: Conductor): Promise<void> {
  await Promise.resolve();
  for (let n = 0; n < 6; n++) {
    conductor.ingestRuntimeEvent({
      source: "opencode",
      sourceEventId: `e${n}`,
      type: "turn_completed",
      payload: { sessionId: "rt-1", summary: `turn ${n} ${"x".repeat(3000)}` },
      receivedAt: ctx.clock.now() + n,
    });
  }
  ctx.runtime.setContextUsage("rt-1", { tokens: 900, limit: 1000 });
}

async function run(strategy: "runtime" | "local", native = false) {
  const { ctx, conductor, plan } = setup(strategy, native);
  conductor.submitPlan(plan.id);
  await underPressure(ctx, conductor);
  await conductor.tick();
  const audit = mustExistRow(
    checkedRow(
      z.object({ after_json: z.string() }),
      ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'session.compacted'").get(),
    ),
    "row",
  );
  const artifact = mustExistRow(
    checkedRow(
      z.object({ path: z.string() }),
      ctx.db.query("SELECT path FROM artifacts WHERE kind = 'compaction'").get(),
    ),
    "row",
  );
  const projected = decoded(
    JSON.parse(readFileSync(artifact.path, "utf8")),
    z.object({ entries: z.array(z.object({ id: z.string() })) }),
  );
  return { ctx, audit: jsonRecord(audit.after_json), projected, plan };
}

describe("compaction strategy", () => {
  test("local never calls the runtime's compact", async () => {
    const { ctx, audit } = await run("local");
    expect(ctx.runtime.compacts).toEqual([]);
    expect(textIn(audit, "path")).toBe("projected");
  });

  test("runtime calls compact and is labelled runtimeCompact", async () => {
    const { ctx, audit } = await run("runtime");
    expect(ctx.runtime.compacts).toContain("rt-1");
    expect(textIn(audit, "path")).toBe("runtimeCompact");
  });

  test("a native adapter is preferred and audited", async () => {
    const { ctx, audit } = await run("runtime", true);
    expect(ctx.runtime.compacts).toContain("rt-1");
    expect(textIn(audit, "path")).toBe("native");
    const native = mustExistRow(
      checkedRow(
        countRowSchema,
        ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.native_compaction'").get(),
      ),
      "row",
    );
    expect(native.n).toBe(1);
  });

  test("the retained recent window is unchanged in every path", async () => {
    const runs = [await run("local"), await run("runtime"), await run("runtime", true)];
    const tails = runs.map(({ ctx, projected }) => {
      const tape = checkedRows(
        idRowSchema,
        ctx.db.query("SELECT id FROM events ORDER BY received_at DESC, rowid DESC LIMIT 2").all(),
      );
      const tapeIds = new Set(tape.map((row) => row.id));
      const projectedIds = projected.entries.map((item) => item.id);
      return [...tapeIds].every((id) => projectedIds.includes(id));
    });
    expect(tails).toEqual([true, true, true]);
  });
});
