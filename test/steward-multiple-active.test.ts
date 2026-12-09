import { describe, expect, test } from "bun:test";
import { observeStewardPlan } from "#src/capabilities/steward/application/slot.ts";
import { addPlan, NOW, slotBase, slotSnapshot } from "#test/steward-slot-fixture.ts";

describe("the Steward multiple-active anomaly", () => {
  test("two active plans keep the oldest and report the anomaly", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-b", status: "active", createdAt: NOW + 1 });
    addPlan(db, { id: "pl-a", status: "active", createdAt: NOW });
    const slot = observeStewardPlan(slotSnapshot(db), null);
    expect(slot.kind).toBe("active");
    expect(slot.plan?.id).toBe("pl-a");
    expect(slot.hasMultipleActivePlans).toBe(true);
  });

  test("three active plans still keep the oldest", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-c", status: "active", createdAt: NOW + 2 });
    addPlan(db, { id: "pl-a", status: "active", createdAt: NOW });
    addPlan(db, { id: "pl-b", status: "active", createdAt: NOW + 1 });
    const slot = observeStewardPlan(slotSnapshot(db), null);
    expect(slot.plan?.id).toBe("pl-a");
    expect(slot.hasMultipleActivePlans).toBe(true);
  });

  test("one active plan has no anomaly flag", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-one", status: "active" });
    const slot = observeStewardPlan(slotSnapshot(db), null);
    expect(slot.kind).toBe("active");
    expect(slot.hasMultipleActivePlans).toBe(false);
  });
});
