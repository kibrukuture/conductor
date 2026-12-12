import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { escalateBlockedSteps } from "#src/capabilities/plans/application/escalation.ts";
import {
  digestFor,
  FAILURE_RULES,
  MAX_ATTEMPTS,
  ruleFor,
  shouldRepair,
} from "#src/capabilities/plans/application/failure/classes.ts";
import { requestRepair, requeueBlockedRepairs } from "#src/capabilities/plans/application/failure/request.ts";
import { stepRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows, idRowSchema } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function seed(attemptCount: number, stepStatus = "blocked", planStatus = "blocked"): { db: Database; step: StepRow } {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws','w','/tmp/w','{}',?,?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES ('se','ws','opencode','rt','auto',?,?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES ('pl','se',1,'t','g',?,?,?)",
  ).run(planStatus, NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, max_attempts, attempt_count, created_at, updated_at)
     VALUES ('st','pl',1,'k','t','d','[]','[]',?,3,?,?,?)`,
  ).run(stepStatus, attemptCount, NOW, NOW);
  const step = checkedRow(stepRowSchema, db.query("SELECT * FROM steps WHERE id = 'st'").get(stepId())) ?? null;
  if (!step) throw new Error("seed failed");
  return { db, step };
}

function stepId(): string {
  return "st";
}

function stepOf(db: Database): StepRow {
  const step = checkedRow(stepRowSchema, db.query("SELECT * FROM steps WHERE id='st'").get());
  if (!step) throw new Error("no step");
  return step;
}

describe("failure classes and the ladder", () => {
  test("the class list is closed and only exhausted or impossible cases are terminal", () => {
    expect(FAILURE_RULES.length).toBeGreaterThanOrEqual(9);
    const terminal = FAILURE_RULES.filter((rule) => rule.isTerminal)
      .map((rule) => rule.kind)
      .sort();
    expect(terminal).toEqual(["attempts_exhausted", "worktree_unsupported"]);
    for (const rule of FAILURE_RULES) expect(rule.remedy.length).toBeGreaterThan(0);
    expect(ruleFor("binding_missing").remedy).toContain("commit");
    expect(ruleFor("merge_failed").isTerminal).toBe(false);
    expect(ruleFor("identity_stale").isTerminal).toBe(false);
  });

  test("a repair carries a typed digest, reopens the plan and is audited", () => {
    const { db, step } = seed(1);
    const digest = requestRepair(db, step, "binding_missing", NOW, { files: ["a.ts"] });
    expect(digest.kind).toBe("binding_missing");
    expect(digest.remedy).toContain("commit");
    expect(digest.commands.length).toBeGreaterThan(0);
    expect(digest.postCondition.length).toBeGreaterThan(0);
    expect(digest.files).toEqual(["a.ts"]);
    expect(stepOf(db).status).toBe("repairing");
    expect(stepOf(db).dispatch_blocked_json).toContain("binding_missing");
    expect(
      checkedRow(z.object({ status: z.string() }), db.query("SELECT status FROM plans WHERE id='pl'").get())?.status,
    ).toBe("active");
    const audit = checkedRows(
      z.object({ action: z.string() }),
      db.query("SELECT action FROM audit_log WHERE entity_id='st'").all(),
    );
    expect(audit.map((entry) => entry.action)).toContain("step.repair_requested");
  });

  test("a terminal class refuses a repair and the cap stops repairing", () => {
    const { db, step } = seed(1);
    expect(() => requestRepair(db, step, "worktree_unsupported", NOW)).toThrow("terminal");
    expect(shouldRepair("binding_missing", 1)).toBe(true);
    expect(shouldRepair("binding_missing", MAX_ATTEMPTS)).toBe(false);
    // A step that climbed a level was given more attempts, and may use them.
    expect(shouldRepair("binding_missing", MAX_ATTEMPTS, MAX_ATTEMPTS + 2)).toBe(true);
    expect(shouldRepair("gate_change_refused", 1)).toBe(true);
    expect(shouldRepair("acceptance_failed", MAX_ATTEMPTS - 1)).toBe(true);
    expect(digestFor("merge_failed", { files: ["x.ts", "y.ts"] }).files).toEqual(["x.ts", "y.ts"]);
  });

  test("escalation is on by default and has no cap: a stuck step always climbs again", async () => {
    expect(DEFAULT_CONFIG.policy.escalation.enabled).toBe(true);
    const blocked = seed(3);
    expect(await escalateBlockedSteps({ db: blocked.db, config: DEFAULT_CONFIG, now: () => NOW })).toBe(1);
    expect(stepOf(blocked.db).status).toBe("ready");
    expect(stepOf(blocked.db).max_attempts).toBe(5);
    expect(stepOf(blocked.db).escalated_at).not.toBeNull();
    // Reopened, so nothing to do until it is stuck again.
    expect(await escalateBlockedSteps({ db: blocked.db, config: DEFAULT_CONFIG, now: () => NOW + 1 })).toBe(0);
    blocked.db.query("UPDATE steps SET status = 'blocked', attempt_count = 5 WHERE id = 'st'").run();
    expect(await escalateBlockedSteps({ db: blocked.db, config: DEFAULT_CONFIG, now: () => NOW + 2 })).toBe(1);
    expect(stepOf(blocked.db).max_attempts).toBe(7);

    // A step blocked before using its attempts was blocked on purpose (by the
    // owner or a dispatch gate), and a stale step waits on truth: both stay.
    const held = seed(1, "blocked", "active");
    expect(await escalateBlockedSteps({ db: held.db, config: DEFAULT_CONFIG, now: () => NOW })).toBe(0);
    expect(stepOf(held.db).status).toBe("blocked");
    const stale = seed(3, "stale", "active");
    expect(await escalateBlockedSteps({ db: stale.db, config: DEFAULT_CONFIG, now: () => NOW })).toBe(0);

    const capped = seed(MAX_ATTEMPTS, "blocked", "active");
    expect(await escalateBlockedSteps({ db: capped.db, config: DEFAULT_CONFIG, now: () => NOW })).toBe(1);
    expect(stepOf(capped.db).status).toBe("ready");
  });

  test("a restart requeues a blocked repair once per generation", () => {
    const { db, step } = seed(2);
    requestRepair(db, step, "binding_missing", NOW);
    db.query("UPDATE steps SET status='blocked' WHERE id='st'").run();
    expect(requeueBlockedRepairs(db, NOW + 1, "gen-1")).toBe(1);
    expect(stepOf(db).status).toBe("ready");
    expect(requeueBlockedRepairs(db, NOW + 2, "gen-1")).toBe(0);
    expect(requeueBlockedRepairs(db, NOW + 3, "gen-2")).toBe(0);
  });

  test("no blocked step in this history has zero attempts", () => {
    const { db } = seed(1);
    const offenders = checkedRows(
      idRowSchema,
      db.query("SELECT id FROM steps WHERE status = 'blocked' AND attempt_count = 0").all(),
    );
    expect(offenders).toEqual([]);
  });
});
