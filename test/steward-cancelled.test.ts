import { describe, expect, test } from "bun:test";
import { observeStewardPlan } from "#src/capabilities/steward/application/slot.ts";
import { addPlan, slotBase, slotSnapshot } from "#test/steward-slot-fixture.ts";

describe("the Steward abandons a cancelled handoff", () => {
  test("a cancelled plan named by lastPlanId is the cancelled slot", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-cancelled", status: "cancelled" });
    const slot = observeStewardPlan(slotSnapshot(db), "pl-cancelled");
    expect(slot.kind).toBe("cancelled");
    expect(slot.plan?.id).toBe("pl-cancelled");
  });

  test("a cancelled plan that was not the handoff is ignored", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-cancelled", status: "cancelled" });
    const slot = observeStewardPlan(slotSnapshot(db), null);
    expect(slot.kind).toBe("none");
    expect(slot.plan).toBeNull();
  });

  test("another plan's cancellation is not the handoff", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-cancelled", status: "cancelled" });
    addPlan(db, { id: "pl-other", status: "cancelled" });
    const slot = observeStewardPlan(slotSnapshot(db), "pl-other");
    expect(slot.kind).toBe("cancelled");
    expect(slot.plan?.id).toBe("pl-other");
  });
});
