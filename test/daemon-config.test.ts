import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

describe("the daemon config guard", () => {
  test("a lease TTL at or below the tick is refused at startup", () => {
    expect(() =>
      makeCtx({
        config: {
          ...DEFAULT_CONFIG,
          daemon: { ...DEFAULT_CONFIG.daemon, tickMs: 1_000, leaseTtlMs: 1_000 },
        },
      }),
    ).toThrow(/leaseTtlMs/);
  });

  test("the default TTL is longer than the tick", () => {
    expect(() => makeCtx({})).not.toThrow();
    expect(DEFAULT_CONFIG.daemon.leaseTtlMs).toBeGreaterThan(DEFAULT_CONFIG.daemon.tickMs);
  });
});
