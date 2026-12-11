/**
 * How Conductor changes approach when work keeps failing. There is no last
 * level and no "the agent failed": after a new approach the order repeats.
 * The final check and every step climb the same order.
 */
export const REPAIR_LEVEL_ORDER = ["repair", "research", "stronger_model", "new_approach"] as const;
export type RepairLevel = (typeof REPAIR_LEVEL_ORDER)[number];

/** The level reached after this many unsolved rounds; it wraps round. */
export function repairLevelAt(roundCount: number): RepairLevel {
  return REPAIR_LEVEL_ORDER[roundCount % REPAIR_LEVEL_ORDER.length] ?? "repair";
}

/** What the agent must do at each level, in its own words. */
export const LEVEL_ORDERS: Record<RepairLevel, readonly string[]> = {
  repair: ["Fix the cause so the check passes."],
  research: [
    "This failure survived your previous fixes: the approach so far did not work.",
    "Before changing code, research it deeply: search the web, read the official documentation and the source of",
    "the tools and libraries involved, and find the real cause. Write down what you found and the sources, then fix it.",
  ],
  stronger_model: [
    "This failure has survived repeated fixes and research. You are a stronger model brought in for it.",
    "Re-read the failure from scratch, verify every assumption the earlier attempts made, and fix the real cause.",
  ],
  new_approach: [
    "This failure has survived every fix so far. Stop repeating what was tried.",
    "First write down what was tried and why it failed. Then solve it a different way: a different design,",
    "library or structure for the failing part. The result must still pass every check.",
  ],
};
