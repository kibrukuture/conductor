import { describe, expect, test } from "bun:test";
import { indexFor, sanitizeFtsQuery, searchIndex } from "#src/engine/domain.ts";
import { mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const now = 1_700_000_000_000;

describe("search index", () => {
  test("an event is found by a word in its payload", () => {
    const ctx = makeCtx();
    ctx.conductor.ingestIntegrationEvent({
      source: "linear",
      sourceEventId: "issue:1:t",
      type: "integration_task_created",
      payload: {
        task: { source: "linear", sourceId: "1", title: "Kubernetes upgrade", dedupeKey: "linear:issue:1:t" },
        raw: {},
      },
      receivedAt: now,
    });
    const hits = ctx.conductor.search("kubernetes");
    expect(hits.length).toBe(1);
    expect(mustExist(hits[0], "hits[0]").kind).toBe("event");
  });

  test("a step is found by its title and a plan by its goal", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "Harden the parser",
      goal: "Reject malformed tokens",
      steps: [{ key: "s1", title: "Add token validation", description: "check ranges", acceptance: [] }],
    });
    const stepHits = ctx.conductor.search("validation");
    expect(stepHits.some((h) => h.kind === "step")).toBe(true);
    const planHits = ctx.conductor.search("malformed");
    expect(planHits.some((h) => h.kind === "plan" && h.entityId === plan.id)).toBe(true);
  });

  test("filtering by kind works", () => {
    const ctx = makeCtx({ attach: true });
    ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "same word",
      goal: "same word",
      steps: [{ key: "s1", title: "same word", description: "d", acceptance: [] }],
    });
    const all = ctx.conductor.search("word");
    expect(new Set(all.map((h) => h.kind)).size).toBeGreaterThan(1);
    const onlyPlans = ctx.conductor.search("word", { kind: "plan" });
    expect(onlyPlans.every((h) => h.kind === "plan")).toBe(true);
  });

  test("no match returns an empty array", () => {
    const ctx = makeCtx();
    expect(ctx.conductor.search("zzzznotpresent")).toEqual([]);
    expect(ctx.conductor.search("   ")).toEqual([]);
  });

  test("quotes, operators and wildcards do not throw", () => {
    const ctx = makeCtx();
    for (const query of ['"unterminated', "a OR b", "a*", "NEAR(x y)", "(", "-negated", "col:value"]) {
      expect(() => ctx.conductor.search(query)).not.toThrow();
    }
    expect(sanitizeFtsQuery("a OR b*")).toBe('"a" AND "OR" AND "b"');
    expect(sanitizeFtsQuery("a b", "OR")).toBe('"a" OR "b"');
  });

  test("indexing the same entity twice replaces its text", () => {
    const db = openDatabase(":memory:");
    indexFor(db, "plan", "p1", "first version", now);
    indexFor(db, "plan", "p1", "second version", now);
    expect(searchIndex(db, "first")).toEqual([]);
    expect(searchIndex(db, "second").length).toBe(1);
    expect(
      mustExistRow(checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM search_index").get()), "row").n,
    ).toBe(1);
  });

  test("the limit caps the hits", () => {
    const db = openDatabase(":memory:");
    for (let i = 0; i < 5; i++) indexFor(db, "step", `s${i}`, `shared keyword ${i}`, now);
    expect(searchIndex(db, "shared", { limit: 2 }).length).toBe(2);
  });
});
