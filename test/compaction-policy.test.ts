import { describe, expect, test } from "bun:test";
import {
  type CompactionPolicyFull,
  decideCompaction,
  type PressureSignals,
} from "#src/capabilities/compaction/index.ts";

const POLICY: CompactionPolicyFull = {
  keepRecentItems: 12,
  toolResultMaxChars: 600,
  proseTokens: 400,
  maxSummaryPasses: 2,
  pressureRatio: 0.8,
  minFillRatio: 0.5,
  cooldownMs: 30 * 60_000,
  scoreThreshold: 3,
  weights: { fill: 2, projected: 2, latency: 2, failures: 1, resets: 2, repairs: 1, canary: 10 },
};

const signals = (overrides: Partial<PressureSignals> = {}): PressureSignals => ({
  fillRatio: 0,
  projectedRatio: 0,
  latencyFactor: 1,
  failuresLastHour: 0,
  resets: 0,
  repairs: 0,
  canaryFailed: false,
  minutesSinceLastCompaction: null,
  ...overrides,
});

describe("compaction decision", () => {
  test("fill alone is not enough", () => {
    const decision = decideCompaction(signals({ fillRatio: 0.85 }), POLICY);
    expect(decision.score).toBe(2);
    expect(decision.compact).toBe(false);
  });

  test("fill plus slow turns crosses the threshold", () => {
    const decision = decideCompaction(signals({ fillRatio: 0.85, latencyFactor: 2 }), POLICY);
    expect(decision.score).toBe(4);
    expect(decision.compact).toBe(true);
    expect(decision.reasons.join(" ")).toContain("slower");
  });

  test("a projected overflow counts even below the fill threshold", () => {
    const decision = decideCompaction(signals({ fillRatio: 0.7, projectedRatio: 0.95, failuresLastHour: 2 }), POLICY);
    expect(decision.compact).toBe(true);
  });

  test("a failed canary overrides everything", () => {
    const decision = decideCompaction(signals({ fillRatio: 0.1, canaryFailed: true }), POLICY);
    expect(decision.compact).toBe(true);
  });

  test("a small context stays alone even with noise", () => {
    const decision = decideCompaction(
      signals({ fillRatio: 0.2, latencyFactor: 3, failuresLastHour: 5, resets: 5 }),
      POLICY,
    );
    expect(decision.compact).toBe(false);
    expect(decision.reasons.join(" ")).toContain("minimum fill");
  });

  test("hysteresis: no compaction right after one", () => {
    const decision = decideCompaction(
      signals({ fillRatio: 0.95, latencyFactor: 3, minutesSinceLastCompaction: 5 }),
      POLICY,
    );
    expect(decision.compact).toBe(false);
    expect(decision.reasons.join(" ")).toContain("compacted 5 minutes ago");
  });

  test("after the cooldown it may compact again", () => {
    const decision = decideCompaction(
      signals({ fillRatio: 0.95, latencyFactor: 3, minutesSinceLastCompaction: 31 }),
      POLICY,
    );
    expect(decision.compact).toBe(true);
  });

  test("repairs and resets are evidence", () => {
    const decision = decideCompaction(signals({ fillRatio: 0.82, repairs: 2, resets: 2 }), POLICY);
    expect(decision.compact).toBe(true);
    expect(decision.score).toBe(5);
  });
});
