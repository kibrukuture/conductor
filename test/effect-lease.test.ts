import { describe, expect, test } from "bun:test";
import { cancelEffect, type EffectHost, type EffectOptions, withEffect } from "#src/capabilities/effects/index.ts";
import { openDatabase } from "#src/shared/db.ts";

function setup() {
  const db = openDatabase(":memory:");
  let now = 1_000_000;
  const host: EffectHost = {
    db,
    owner: "test",
    now: () => now,
    sleep: () => Promise.resolve(),
  };
  const options = (overrides: Partial<EffectOptions> = {}): EffectOptions => ({
    kind: "final-gate",
    entityId: "p1",
    idempotencyKey: "k1",
    ttlMs: 60_000,
    heartbeatMs: 60_000,
    maxAttempts: 3,
    classify: () => "deterministic",
    ...overrides,
  });
  return {
    db,
    host,
    options,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("withEffect", () => {
  test("two concurrent calls produce one effect and one busy", async () => {
    const { host, options } = setup();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const first = withEffect(host, options(), async () => {
      calls += 1;
      await gate;
      return "ok";
    });
    const second = await withEffect(host, options(), async () => {
      await Promise.resolve();
      calls += 1;
      return "no";
    });
    expect(second).toEqual({ status: "busy" });
    release();
    expect(await first).toEqual({ status: "done", outcome: "ok", attempt: 1, replayed: false });
    expect(calls).toBe(1);
  });

  test("a replay returns the recorded outcome and does not run again", async () => {
    const { host, options } = setup();
    let calls = 0;
    const first = await withEffect(host, options({ idempotencyKey: "replay" }), async () => {
      await Promise.resolve();
      calls += 1;
      return "once";
    });
    expect(first).toEqual({ status: "done", outcome: "once", attempt: 1, replayed: false });
    const again = await withEffect(host, options({ idempotencyKey: "replay" }), async () => {
      await Promise.resolve();
      calls += 1;
      return "twice";
    });
    expect(again).toEqual({ status: "done", outcome: null, attempt: 1, replayed: true });
    expect(calls).toBe(1);
  });

  test("an expired lease is taken over with token + 1 and the old write is fenced", async () => {
    const { host, options, advance } = setup();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const currents: boolean[] = [];
    const first = withEffect(
      host,
      options({ entityId: "p2", idempotencyKey: "a", ttlMs: 1_000, maxAttempts: 1 }),
      async (context) => {
        await gate;
        currents.push(context.isCurrent());
        return context.token;
      },
    );
    advance(2_000);
    const second = await withEffect(
      host,
      options({ entityId: "p2", idempotencyKey: "b", ttlMs: 1_000, maxAttempts: 1 }),
      async (context) => {
        await Promise.resolve();
        return context.token;
      },
    );
    expect(second).toEqual({ status: "done", outcome: 2, attempt: 1, replayed: false });
    release();
    expect(await first).toEqual({ status: "cancelled" });
    expect(currents[0]).toBe(false);
  });

  test("a transient failure retries with jitter and then succeeds", async () => {
    const { db, host, options } = setup();
    const result = await withEffect(
      host,
      options({ entityId: "p3", idempotencyKey: "t", classify: () => "transient" }),
      async (context) => {
        await Promise.resolve();
        if (context.attempt === 1) throw new Error("flaky");
        return "ok";
      },
    );
    expect(result).toEqual({ status: "done", outcome: "ok", attempt: 2, replayed: false });
    const retried = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'effect.retried'")
      .get();
    expect(retried?.n).toBe(1);
  });

  test("a deterministic failure stops without a retry", async () => {
    const { db, host, options } = setup();
    const result = await withEffect(
      host,
      options({ entityId: "p4", idempotencyKey: "d", classify: () => "deterministic" }),
      async () => {
        await Promise.resolve();
        throw new Error("bad input");
      },
    );
    expect(result).toEqual({ status: "failed", reason: "bad input", attempt: 1 });
    const retried = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'effect.retried'")
      .get();
    expect(retried?.n).toBe(0);
  });

  test("a cancel stops the run and is audited", async () => {
    const { db, host, options } = setup();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = withEffect(host, options({ entityId: "p5", idempotencyKey: "c" }), async () => {
      await gate;
      return "late";
    });
    expect(cancelEffect(host, "final-gate", "p5")).toBe(true);
    release();
    expect(await running).toEqual({ status: "cancelled" });
    const cancelled = db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'effect.cancelled'")
      .get();
    expect(cancelled?.n).toBe(1);
  });
});
