import { describe, expect, test } from "bun:test";
import { latestFact, listFacts, publishFact } from "#src/capabilities/facts/index.ts";
import { openDatabase } from "#src/shared/db.ts";
import { errorOf } from "#test/helpers.ts";

const NOW = 1_700_000_000_000;

function publish(db: ReturnType<typeof openDatabase>, overrides: Partial<Parameters<typeof publishFact>[1]> = {}) {
  return publishFact(db, {
    author: "planner",
    scope: "cohort",
    subject: "seat-quota",
    claim: "the workspace quota counts live seats",
    evidence: [{ kind: "test", path: "test/seat-quota.test.ts" }],
    now: NOW,
    ...overrides,
  });
}

describe("the fact store", () => {
  test("publishes versions that supersede the previous one", () => {
    const db = openDatabase(":memory:");
    const first = publish(db);
    const second = publish(db, { claim: "the cohort quota is per cohort", now: NOW + 1 });

    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect(second.supersedes).toBe(first.id);
    expect(latestFact(db, { author: "planner", subject: "seat-quota" })?.id).toBe(second.id);
    expect(listFacts(db, { subject: "seat-quota" }).map((fact) => fact.version)).toEqual([2, 1]);
    expect(listFacts(db).length).toBe(2);
  });

  test("a query returns only the facts visible at its scope", () => {
    const db = openDatabase(":memory:");
    publish(db, { scope: "node", subject: "node-only" });
    publish(db, { scope: "cohort", subject: "cohort-only" });
    publish(db, { scope: "tree", subject: "tree-only" });
    publish(db, { scope: "global", subject: "global-only" });

    expect(listFacts(db, { scope: "node" }).map((fact) => fact.subject)).toEqual([
      "cohort-only",
      "global-only",
      "node-only",
      "tree-only",
    ]);
    expect(listFacts(db, { scope: "cohort" }).map((fact) => fact.subject)).toEqual([
      "cohort-only",
      "global-only",
      "tree-only",
    ]);
    expect(listFacts(db, { scope: "tree" }).map((fact) => fact.subject)).toEqual(["global-only", "tree-only"]);
    expect(listFacts(db, { scope: "global" }).map((fact) => fact.subject)).toEqual(["global-only"]);
  });

  test("the evidence round-trips and the append keeps the old row", () => {
    const db = openDatabase(":memory:");
    const first = publish(db);
    publish(db, { now: NOW + 1 });

    expect(first.evidence).toEqual([{ kind: "test", path: "test/seat-quota.test.ts" }]);
    const rows = db.query("SELECT COUNT(*) AS n FROM facts").get();
    expect(rows).toEqual({ n: 2 });
  });

  test("a bad version or confidence is refused", () => {
    const db = openDatabase(":memory:");
    const zero = errorOf(
      (() => {
        try {
          publish(db, { version: 0 });
        } catch (error) {
          return error;
        }
        return null;
      })(),
    );
    expect(zero.code).toBe("invalid_input");

    let caught: unknown;
    try {
      publish(db, { confidence: 2 });
    } catch (error) {
      caught = error;
    }
    expect(errorOf(caught).code).toBe("invalid_input");
  });

  test("a replay of the same author, subject and version writes once", () => {
    const db = openDatabase(":memory:");
    const first = publish(db);
    const replay = publish(db, { version: first.version, claim: "a different claim", now: NOW + 1 });

    expect(replay.id).toBe(first.id);
    expect(replay.claim).toBe(first.claim);
    expect(listFacts(db, { subject: "seat-quota" }).length).toBe(1);
  });

  test("a version that does not exist and does not exceed the latest is refused", () => {
    const db = openDatabase(":memory:");
    publish(db, { version: 5 });
    let caught: unknown;
    try {
      publish(db, { version: 1 });
    } catch (error) {
      caught = error;
    }
    expect(errorOf(caught).code).toBe("conflict");
  });
});
