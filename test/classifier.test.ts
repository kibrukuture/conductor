import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { classify, DEFAULT_THRESHOLDS } from "#src/agent/classifier.ts";

const CORPUS: { prompt: string; band: "ephemeral" | "ask" | "propose" }[] = [
  { prompt: "What does the lease table do?", band: "ephemeral" },
  { prompt: "Explain how the outbox works", band: "ephemeral" },
  { prompt: "hi", band: "ephemeral" },
  { prompt: "Fix the null check in src/foo.ts", band: "ephemeral" },
  { prompt: "Build a REST API with auth, tests, and docs", band: "ask" },
  { prompt: "Check Sentry for new errors and fix them", band: "ask" },
  { prompt: "Fix the flaky lease test: it fails in CI, add a regression test, make the suite pass", band: "propose" },
  {
    prompt: "Migrate the Postgres schema to SQLite across the data layer, keep the API stable, run the test suite",
    band: "propose",
  },
  { prompt: "/conductor refactor the scheduler", band: "propose" },
];

describe("classifier corpus", () => {
  for (const { prompt, band } of CORPUS) {
    test(`${band}: ${prompt}`, () => {
      const result = classify(prompt);
      expect(result.decision).toBe(band);
      if (band === "ephemeral") expect(result.score).toBeLessThan(DEFAULT_THRESHOLDS.ask);
      if (band !== "ephemeral") expect(result.score).toBeGreaterThanOrEqual(DEFAULT_THRESHOLDS.ask);
    });
  }
});

describe("classifier properties", () => {
  test("an explicit /conductor command always scores 100", () => {
    fc.assert(
      fc.property(fc.string(), (rest) => {
        const result = classify(`/conductor ${rest}`);
        expect(result.score).toBe(100);
        expect(result.decision).not.toBe("ephemeral");
      }),
    );
  });

  test("a pure question never attaches", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("what is", "why does", "how does", "explain", "describe"),
        fc.string({ maxLength: 60 }).filter((s) => !/[.!?]/.test(s)),
        (prefix, rest) => {
          const result = classify(`${prefix} ${rest}?`);
          expect(result.score).toBeLessThan(DEFAULT_THRESHOLDS.ask);
          expect(result.decision).toBe("ephemeral");
        },
      ),
    );
  });

  test("score is always the clamped sum of its reasons", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const result = classify(text);
        if (result.reasons.some((r) => r.rule === "P1_explicit_command")) return;
        const sum = result.reasons.reduce((acc, r) => acc + r.delta, 0);
        expect(result.score).toBe(Math.min(100, Math.max(0, sum)));
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(100);
      }),
    );
  });

  test("adding a positive scope signal never lowers the score", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const before = classify(text).score;
        const after = classify(`${text} across the repository`).score;
        expect(after).toBeGreaterThanOrEqual(before);
      }),
    );
  });

  test("classification is deterministic and the request hash ignores whitespace and case", () => {
    const a = classify("Fix  the LEASE race");
    const b = classify("fix the lease race");
    expect(a.score).toBe(b.score);
    expect(a.decision).toBe(b.decision);
    expect(a.requestHash).toBe(b.requestHash);
    expect(classify("Fix  the LEASE race")).toEqual(a);
  });

  test("mode off never attaches, mode on attaches at or above the ask threshold", () => {
    const prompt = "Check Sentry for new errors and fix them";
    expect(classify(prompt, { mode: "off" }).decision).toBe("disabled");
    expect(classify(prompt, { mode: "on" }).decision).toBe("ask");
    expect(classify(prompt, { mode: "on", autoAccept: true }).decision).toBe("attached");
  });

  test("thresholds change decisions, not scores", () => {
    const prompt = "Build a REST API with auth, tests, and docs";
    const base = classify(prompt);
    const strict = classify(prompt, { thresholds: { ask: 60, propose: 90 } });
    expect(strict.score).toBe(base.score);
    expect(base.decision).toBe("ask");
    expect(strict.decision).toBe("ephemeral");
  });

  test("every non-zero score is explained", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const result = classify(text);
        if (result.score > 0) expect(result.reasons.length).toBeGreaterThan(0);
      }),
    );
  });
});
