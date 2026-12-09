import { describe, expect, test } from "bun:test";
import { observeStewardPlan } from "#src/capabilities/steward/application/slot.ts";
import { addPlan, NOW, slotBase, slotSnapshot } from "#test/steward-slot-fixture.ts";

describe("the Steward waits on an approval slot", () => {
  test("an awaiting_approval plan is the slot", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-wait", status: "awaiting_approval" });
    const slot = observeStewardPlan(slotSnapshot(db), null);
    expect(slot.kind).toBe("awaiting_approval");
    expect(slot.plan?.id).toBe("pl-wait");
  });

  test("awaiting_approval wins over a done handoff", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-done", status: "done", createdAt: NOW });
    addPlan(db, { id: "pl-wait", status: "awaiting_approval", createdAt: NOW + 1 });
    const slot = observeStewardPlan(slotSnapshot(db), "pl-done");
    expect(slot.kind).toBe("awaiting_approval");
    expect(slot.plan?.id).toBe("pl-wait");
  });

  test("a draft is not a slot while an approval waits", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-wait", status: "awaiting_approval" });
    addPlan(db, { id: "pl-draft", status: "draft", createdAt: NOW + 1 });
    const slot = observeStewardPlan(slotSnapshot(db), null);
    expect(slot.kind).toBe("awaiting_approval");
    expect(slot.plan?.id).toBe("pl-wait");
  });

  test("blocked still wins over awaiting_approval", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-blocked", status: "blocked", createdAt: NOW });
    addPlan(db, { id: "pl-wait", status: "awaiting_approval", createdAt: NOW + 1 });
    const slot = observeStewardPlan(slotSnapshot(db), null);
    expect(slot.kind).toBe("blocked");
    expect(slot.plan?.id).toBe("pl-blocked");
  });
});
