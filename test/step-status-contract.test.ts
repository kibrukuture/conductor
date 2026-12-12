import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { STEP_EXITS, STEP_STATUSES } from "#src/capabilities/plans/domain/step-status.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

function checkedStatuses(): string[] {
  const db = openDatabase(":memory:");
  const table = checkedRow(
    z.object({ sql: z.string() }),
    db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get(),
  );
  if (!table) throw new Error("steps table is missing");
  const match = /status\s+TEXT\s+NOT\s+NULL\s+CHECK\s*\(\s*status\s+IN\s*\(([^)]+)\)/.exec(table.sql);
  if (!match?.[1]) throw new Error("steps status CHECK is missing");
  return match[1]
    .split(",")
    .map((entry) => entry.trim().replace(/^'|'$/g, ""))
    .filter((entry) => entry.length > 0);
}

describe("the step status contract", () => {
  test("every status in the steps CHECK has an entry in the contract", () => {
    expect(checkedStatuses()).toEqual([...STEP_STATUSES]);
    expect(Object.keys(STEP_EXITS).sort()).toEqual([...STEP_STATUSES].sort());
  });

  test("every transition target is a known status and no state loops to itself", () => {
    for (const status of STEP_STATUSES) {
      for (const target of STEP_EXITS[status]) {
        expect(STEP_STATUSES).toContain(target);
        expect(target).not.toBe(status);
      }
    }
  });

  test("every state except the intentional terminal cancelled has an exit", () => {
    for (const status of STEP_STATUSES) {
      if (status === "cancelled") {
        expect(STEP_EXITS[status]).toEqual([]);
        continue;
      }
      expect(STEP_EXITS[status].length).toBeGreaterThan(0);
    }
  });

  test("unverified and stale reach proof, the queue and a block", () => {
    const queue = ["pending", "ready"];
    for (const status of ["unverified", "stale"] as const) {
      const targets = STEP_EXITS[status];
      expect(targets).toContain("done");
      expect(targets.some((target) => queue.includes(target))).toBe(true);
    }
    expect(STEP_EXITS.unverified).toContain("blocked");
    expect(STEP_EXITS.unverified).toContain("cancelled");
    expect(STEP_EXITS.stale).toContain("cancelled");
  });
});
