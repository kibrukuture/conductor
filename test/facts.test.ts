import { describe, expect, test } from "bun:test";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { latestFact, listFacts, publishFact } from "#src/capabilities/facts/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { errorOf, jsonRecord, recordsOf, toolResultOf } from "#test/checked-reads.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

// The file covers the fact contract: publish, supersede, dedupe on author,
// subject and version, scope visibility, bad versions, replay and the tools.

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

    const third = publish(db, { claim: "the board is append-only", now: NOW + 2 });

    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect(third.version).toBe(3);
    expect(second.supersedes).toBe(first.id);
    expect(third.supersedes).toBe(second.id);
    expect(latestFact(db, { author: "planner", subject: "seat-quota" })?.id).toBe(third.id);
    expect(listFacts(db, { subject: "seat-quota" }).map((fact) => fact.version)).toEqual([3, 2, 1]);
    expect(listFacts(db).length).toBe(3);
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

describe("the fact tools", () => {
  test("publish and list over the tool surface", async () => {
    const ctx = makeCtx({ attach: true });
    const published = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "conductor_fact_publish",
        arguments: { author: "mcp", scope: "global", subject: "release", claim: "the branch is green" },
      },
    });
    const publishResult = toolResultOf(published);
    expect(publishResult.isError).toBe(false);
    const fact = jsonRecord(mustExist(publishResult.content[0], "content").text);
    expect(fact["subject"]).toBe("release");
    expect(fact["version"]).toBe(1);

    const listed = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "conductor_fact_list", arguments: { scope: "global" } },
    });
    const listResult = toolResultOf(listed);
    expect(listResult.isError).toBe(false);
    const facts = recordsOf(JSON.parse(mustExist(listResult.content[0], "content").text));
    expect(facts.length).toBe(1);
    expect(facts[0]?.["subject"]).toBe("release");
  });

  test("a bad version is an error over the tool surface", async () => {
    const ctx = makeCtx({ attach: true });
    const reply = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "conductor_fact_publish",
        arguments: { author: "mcp", scope: "global", subject: "x", claim: "x", version: 0 },
      },
    });
    expect(toolResultOf(reply).isError).toBe(true);
  });
});

describe("dedupe key", () => {
  test("the same version under a different author is a separate fact", () => {
    const db = openDatabase(":memory:");
    const planner = publish(db, { author: "planner", version: 1 });
    const reviewer = publish(db, { author: "reviewer", version: 1 });

    expect(reviewer.id).not.toBe(planner.id);
    expect(listFacts(db, { subject: "seat-quota" }).length).toBe(2);

    const replay = publish(db, { author: "planner", version: 1, claim: "a different claim" });
    expect(replay.id).toBe(planner.id);
    expect(listFacts(db, { subject: "seat-quota" }).length).toBe(2);
  });
});
