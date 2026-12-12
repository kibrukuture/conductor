import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { createApproval, decideApproval } from "#src/capabilities/approvals/index.ts";
import {
  authorizeGateChange,
  checkGateApproval,
  isGateFile,
  PROTECTED_GATE_FILES,
  validateGateChanges,
} from "#src/capabilities/truth/index.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const NOW = 1_700_000_000_000;

function gateApproval(ctx: ReturnType<typeof makeCtx>, paths: string[]): string {
  const approval = createApproval(ctx.db, {
    kind: "destructive_action",
    payload: { scope: "gate", paths, reason: "test change" },
    channel: "cli",
    expiresAt: NOW + 60_000,
    now: NOW,
  });
  decideApproval(ctx.db, { id: approval.id, decision: "approved", decidedBy: "tester", now: NOW + 1 });
  return approval.id;
}

function audits(ctx: ReturnType<typeof makeCtx>, action: string): { entity_id: string; after_json: string }[] {
  return checkedRows(
    z.object({ entity_id: z.string(), after_json: z.string() }),
    ctx.db.query("SELECT entity_id, after_json FROM audit_log WHERE action = ?").all(action),
  );
}

describe("gate files", () => {
  test("the gate scripts, the rulebook, the schema and the config are protected", () => {
    for (const path of [
      "scripts/ci-workflow.ts",
      "scripts/gate-checks.ts",
      "package.json",
      "conductor.json",
      "src/capabilities/enforcement/application/syntax-scan.ts",
      "src/capabilities/enforcement/application/type-check.ts",
    ]) {
      expect(isGateFile(path)).toBe(true);
    }
    expect(PROTECTED_GATE_FILES).toContain("scripts/gate-checks.ts");
    expect(isGateFile("src/agent/prompt.ts")).toBe(false);
  });

  test("a gate change needs both a declaration and an approval id", () => {
    const message = "feat: change the gate\n\nConductor-Gate-Work: conductor.json";
    expect(validateGateChanges(message, ["conductor.json"])).toEqual([
      "gate files conductor.json changed without a Conductor-Approval id",
    ]);
    const approved = `${message}\nConductor-Approval: 01MAPPROVAL`;
    expect(validateGateChanges(approved, ["conductor.json"])).toEqual([]);
    expect(validateGateChanges(approved, ["src/agent/prompt.ts"])).toEqual([]);
  });
});

describe("the approval is the grant", () => {
  test("no id, a pending approval and an unrelated approval all refuse", () => {
    const ctx = makeCtx({ attach: true });
    expect(checkGateApproval(ctx.db, null, ["scripts/gate-checks.ts"]).ok).toBe(false);

    const pending = createApproval(ctx.db, {
      kind: "destructive_action",
      payload: { scope: "gate", paths: ["scripts/gate-checks.ts"] },
      channel: "cli",
      expiresAt: NOW + 60_000,
      now: NOW,
    });
    expect(checkGateApproval(ctx.db, pending.id, ["scripts/gate-checks.ts"]).reason).toContain("pending");

    const unrelated = createApproval(ctx.db, {
      kind: "merge_approval",
      payload: { scope: "merge" },
      channel: "cli",
      expiresAt: NOW + 60_000,
      now: NOW,
    });
    decideApproval(ctx.db, { id: unrelated.id, decision: "approved", decidedBy: "tester", now: NOW + 1 });
    expect(checkGateApproval(ctx.db, unrelated.id, ["scripts/gate-checks.ts"]).ok).toBe(false);
  });

  test("an approved approval allows only the paths it names", () => {
    const ctx = makeCtx({ attach: true });
    const id = gateApproval(ctx, ["scripts/gate-checks.ts"]);
    expect(checkGateApproval(ctx.db, id, ["scripts/gate-checks.ts"])).toEqual({
      ok: true,
      reason: null,
      approvalId: id,
    });
    const other = checkGateApproval(ctx.db, id, ["scripts/ci-workflow.ts"]);
    expect(other.ok).toBe(false);
    expect(other.reason).toContain("does not cover scripts/ci-workflow.ts");
  });

  test("the audit records the refusal and the approval", () => {
    const ctx = makeCtx({ attach: true });
    const refused = authorizeGateChange(
      ctx.db,
      "feat: gate\n\nConductor-Gate-Work: scripts/gate-checks.ts",
      ["scripts/gate-checks.ts"],
      NOW,
    );
    expect(refused.ok).toBe(false);
    expect(audits(ctx, "gate.change_refused")).toHaveLength(1);

    const id = gateApproval(ctx, ["scripts/gate-checks.ts"]);
    const allowed = authorizeGateChange(
      ctx.db,
      `feat: gate\n\nConductor-Gate-Work: scripts/gate-checks.ts\nConductor-Approval: ${id}`,
      ["scripts/gate-checks.ts"],
      NOW,
    );
    expect(allowed.ok).toBe(true);
    expect(audits(ctx, "gate.change_approved")).toHaveLength(1);
    expect(audits(ctx, "gate.change_approved")[0]?.entity_id).toBe(id);
  });
});

describe("active acceptance is immutable", () => {
  test("a draft and an active plan can change their steps, a cancelled one cannot", async () => {
    const ctx = makeCtx({ attach: true });
    const steps = [
      { key: "s", title: "S", description: "d", acceptance: [{ kind: "command" as const, command: "true" }] },
    ];
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "p", goal: "g", steps });
    expect(() => ctx.conductor.updatePlan(plan.id, { title: "draft", steps }, "tester")).not.toThrow();

    const submitted = ctx.conductor.submitPlan(plan.id);
    if (submitted.approval) {
      await ctx.conductor.decide(submitted.approval.id, "approved", "tester");
    }
    expect(() => ctx.conductor.updatePlan(plan.id, { title: "active", steps }, "tester")).not.toThrow();

    ctx.conductor.cancelPlan(plan.id, "test");
    expect(() => ctx.conductor.updatePlan(plan.id, { title: "cancelled", steps }, "tester")).toThrow(/can be updated/);
  });
});
