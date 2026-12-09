import { describe, expect, test } from "bun:test";
import { observeStewardPlan } from "#src/capabilities/steward/application/slot.ts";
import { addPlan, NOW, slotBase, slotSnapshot } from "#test/steward-slot-fixture.ts";

describe("the Steward waits on an approval slot", () => {
  test("the handed-off awaiting_approval plan is the slot", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-wait", status: "awaiting_approval" });
    const slot = observeStewardPlan(slotSnapshot(db), "pl-wait");
    expect(slot.kind).toBe("awaiting_approval");
    expect(slot.plan?.id).toBe("pl-wait");
  });

  test("an unrelated awaiting_approval plan is not the slot", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-wait", status: "awaiting_approval" });
    const slot = observeStewardPlan(slotSnapshot(db), null);
    expect(slot.kind).toBe("none");
    expect(slot.plan).toBeNull();
  });

  test("a done handoff wins over an unrelated awaiting_approval plan", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-done", status: "done", createdAt: NOW });
    addPlan(db, { id: "pl-wait", status: "awaiting_approval", createdAt: NOW + 1 });
    const slot = observeStewardPlan(slotSnapshot(db), "pl-done");
    expect(slot.kind).toBe("done");
    expect(slot.plan?.id).toBe("pl-done");
  });

  test("a draft is never a slot while an unrelated approval waits", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-wait", status: "awaiting_approval" });
    addPlan(db, { id: "pl-draft", status: "draft", createdAt: NOW + 1 });
    const slot = observeStewardPlan(slotSnapshot(db), null);
    expect(slot.kind).toBe("none");
    expect(slot.plan).toBeNull();
  });

  test("an unrelated blocked plan does not outrank an unrelated approval", () => {
    const db = slotBase();
    addPlan(db, { id: "pl-blocked", status: "blocked", createdAt: NOW });
    addPlan(db, { id: "pl-wait", status: "awaiting_approval", createdAt: NOW + 1 });
    const slot = observeStewardPlan(slotSnapshot(db), null);
    expect(slot.kind).toBe("none");
    expect(slot.plan).toBeNull();
  });
});
