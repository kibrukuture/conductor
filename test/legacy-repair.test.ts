import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { repairLegacyUnverified } from "#src/capabilities/truth/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema, idRowSchema } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function repo(): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "conductor-legacy-"));
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  return { root, base: git(root, ["rev-parse", "HEAD"]) };
}

interface PlanSeed {
  readonly planId: string;
  readonly status: string;
  readonly baseCommit: string | null;
  readonly stepKeys: readonly string[];
}

function seed(root: string, plans: readonly PlanSeed[]): Database {
  const db = openDatabase(":memory:");
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws','ws',?,?,?)").run(
    root,
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se','ws','opencode','rt',?,?)",
  ).run(NOW, NOW);
  for (const plan of plans) {
    db.query(
      `INSERT INTO plans (id, session_id, version, title, goal, status, base_commit, created_at, updated_at)
       VALUES (?, 'se', 1, 'legacy', 'goal', ?, ?, ?, ?)`,
    ).run(plan.planId, plan.status, plan.baseCommit, NOW, NOW);
    for (const key of plan.stepKeys) {
      const stepId = `st-${key}`;
      db.query(
        `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, 'd', '[]', '[]', 'unverified', ?, ?)`,
      ).run(stepId, plan.planId, key, key, NOW, NOW);
      db.query(
        `INSERT INTO runs (id, step_id, session_id, attempt, status, result_commit, created_at, updated_at)
         VALUES (?, ?, 'se', 1, 'succeeded', NULL, ?, ?)`,
      ).run(`rn-${key}`, stepId, NOW, NOW);
    }
  }
  return db;
}

const PLANS: readonly PlanSeed[] = [
  { planId: "pA", status: "blocked", baseCommit: null, stepKeys: ["a-trailer", "a-noproof"] },
  { planId: "pB", status: "blocked", baseCommit: null, stepKeys: ["b-noproof"] },
  { planId: "pC", status: "paused", baseCommit: null, stepKeys: ["c-noproof"] },
  { planId: "pD", status: "cancelled", baseCommit: "base-sha", stepKeys: ["d-noproof"] },
  { planId: "pE", status: "active", baseCommit: "base-sha", stepKeys: ["e-unverified"] },
];

function commitTrailer(root: string, stepId: string, file: string): string {
  writeFileSync(join(root, file), "export const work = 1;\n");
  git(root, ["add", file]);
  git(root, ["commit", "-q", "-m", `work\n\nConductor-Step: ${stepId}`]);
  return git(root, ["rev-parse", "HEAD"]);
}

function statusOf(db: Database, stepId: string): string {
  return mustExist(
    checkedRow(
      z.object({ status: z.string(), stale_reason: z.string().nullable() }),
      db.query("SELECT status, stale_reason FROM steps WHERE id = ?").get(stepId),
    ),
    "step",
  ).status;
}

function eventCount(db: Database, event: string): number {
  return (
    checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM truth_events WHERE event = ?").get(event))?.n ?? 0
  );
}

function snapshot(db: Database): string {
  return JSON.stringify({
    steps: checkedRows(
      z.object({ id: z.string(), status: z.string(), stale_reason: z.string().nullable() }),
      db.query("SELECT id, status, stale_reason FROM steps ORDER BY id").all(),
    ),
    plans: checkedRows(
      z.object({ id: z.string(), status: z.string() }),
      db.query("SELECT id, status FROM plans ORDER BY id").all(),
    ),
    events: checkedRows(idRowSchema, db.query("SELECT id FROM truth_events").all()).length,
    runs: checkedRows(
      z.object({ id: z.string(), result_commit: z.string().nullable() }),
      db.query("SELECT id, result_commit FROM runs ORDER BY id").all(),
    ),
  });
}

describe("the legacy repair", () => {
  test("a dry run writes nothing and reports the real split", () => {
    const target = repo();
    const db = seed(target.root, PLANS);
    commitTrailer(target.root, "st-a-trailer", "work.ts");
    const before = snapshot(db);

    const report = repairLegacyUnverified(db, { apply: false, now: NOW });
    expect(report.applied).toBe(false);
    expect(report.plans).toBe(4);
    expect(report.rebound).toBe(1);
    expect(report.archived).toBe(4);
    expect(snapshot(db)).toBe(before);
    expect(eventCount(db, "step.legacy_unbound")).toBe(0);
    expect(eventCount(db, "plan.legacy_archived")).toBe(0);
  });

  test("apply rebinds only the trailer and cancels the rest as legacy_unbound", () => {
    const target = repo();
    const db = seed(target.root, PLANS);
    const commitRef = commitTrailer(target.root, "st-a-trailer", "work.ts");

    const report = repairLegacyUnverified(db, { apply: true, now: NOW });
    expect(report.applied).toBe(true);
    expect(report.rebound).toBe(1);
    expect(report.archived).toBe(4);

    expect(statusOf(db, "st-a-trailer")).toBe("done");
    expect(statusOf(db, "st-a-noproof")).toBe("cancelled");
    expect(statusOf(db, "st-b-noproof")).toBe("cancelled");
    expect(statusOf(db, "st-c-noproof")).toBe("cancelled");
    expect(statusOf(db, "st-d-noproof")).toBe("cancelled");
    expect(statusOf(db, "st-e-unverified")).toBe("unverified");
    for (const key of ["a-noproof", "b-noproof", "c-noproof", "d-noproof"]) {
      const step = mustExist(
        checkedRow(
          z.object({ stale_reason: z.string().nullable() }),
          db.query("SELECT stale_reason FROM steps WHERE id = ?").get(`st-${key}`),
        ),
        "step",
      );
      expect(step.stale_reason).toBe("legacy_unbound");
    }
    const run = mustExist(
      checkedRow(
        z.object({ result_commit: z.string().nullable() }),
        db.query("SELECT result_commit FROM runs WHERE id = ?").get("rn-a-trailer"),
      ),
      "run",
    );
    expect(run.result_commit).toBe(commitRef);

    expect(
      mustExist(
        checkedRow(z.object({ status: z.string() }), db.query("SELECT status FROM plans WHERE id = 'pA'").get()),
        "pA",
      ).status,
    ).toBe("cancelled");
    expect(
      mustExist(
        checkedRow(z.object({ status: z.string() }), db.query("SELECT status FROM plans WHERE id = 'pB'").get()),
        "pB",
      ).status,
    ).toBe("cancelled");
    expect(
      mustExist(
        checkedRow(z.object({ status: z.string() }), db.query("SELECT status FROM plans WHERE id = 'pC'").get()),
        "pC",
      ).status,
    ).toBe("paused");
    expect(
      mustExist(
        checkedRow(z.object({ status: z.string() }), db.query("SELECT status FROM plans WHERE id = 'pD'").get()),
        "pD",
      ).status,
    ).toBe("cancelled");
    expect(
      mustExist(
        checkedRow(z.object({ status: z.string() }), db.query("SELECT status FROM plans WHERE id = 'pE'").get()),
        "pE",
      ).status,
    ).toBe("active");

    expect(eventCount(db, "step.rebound")).toBe(1);
    expect(eventCount(db, "step.legacy_unbound")).toBe(4);
    expect(eventCount(db, "plan.legacy_archived")).toBe(4);
    const unbound = mustExist(
      checkedRow(
        z.object({ payload_json: z.string() }),
        db
          .query(
            "SELECT payload_json FROM truth_events WHERE event = 'step.legacy_unbound' ORDER BY created_at LIMIT 1",
          )
          .get(),
      ),
      "event",
    );
    expect(JSON.parse(unbound.payload_json)).toMatchObject({ reason: "legacy_unbound", proof: "absent" });
  });

  test("a done plan with no base in a repository is archived, not marked done", () => {
    const target = repo();
    const db = openDatabase(":memory:");
    db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws','ws',?,?,?)").run(
      target.root,
      NOW,
      NOW,
    );
    db.query(
      "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se','ws','opencode','rt',?,?)",
    ).run(NOW, NOW);
    db.query(
      `INSERT INTO plans (id, session_id, version, title, goal, status, branch, base_commit, final_check_status, created_at, updated_at)
       VALUES ('pl-unbound', 'se', 1, 'legacy', 'goal', 'done', 'conductor/pl-unbound', NULL, 'passed', ?, ?)`,
    ).run(NOW, NOW);
    db.query(
      `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
       VALUES ('st-unbound', 'pl-unbound', 1, 'one', 'one', 'd', '[]', '[]', 'done', ?, ?)`,
    ).run(NOW, NOW);

    const report = repairLegacyUnverified(db, { apply: true, now: NOW });
    expect(report.archivedPlans).toBe(1);
    expect(
      mustExist(
        checkedRow(
          z.object({ status: z.string() }),
          db.query("SELECT status FROM plans WHERE id = 'pl-unbound'").get(),
        ),
        "plan",
      ).status,
    ).toBe("cancelled");
    expect(eventCount(db, "plan.legacy_archived")).toBe(1);

    const second = repairLegacyUnverified(db, { apply: true, now: NOW + 1 });
    expect(second.archivedPlans).toBe(0);
    expect(eventCount(db, "plan.legacy_archived")).toBe(1);
  });

  test("the second apply changes nothing and emits nothing", () => {
    const target = repo();
    const db = seed(target.root, PLANS);
    commitTrailer(target.root, "st-a-trailer", "work.ts");
    repairLegacyUnverified(db, { apply: true, now: NOW });
    const afterFirst = snapshot(db);
    const eventsAfterFirst = checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM truth_events").get())?.n;

    const second = repairLegacyUnverified(db, { apply: true, now: NOW + 1 });
    expect(second.plans).toBe(0);
    expect(second.rebound).toBe(0);
    expect(second.archived).toBe(0);
    expect(snapshot(db)).toBe(afterFirst);
    expect(checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM truth_events").get())?.n).toBe(
      eventsAfterFirst,
    );
  });

  test("a trailer commit that is not an ancestor of HEAD is archived, not rebound", () => {
    const target = repo();
    const db = seed(target.root, [{ planId: "pF", status: "blocked", baseCommit: null, stepKeys: ["f-side"] }]);
    git(target.root, ["checkout", "-q", "-b", "side"]);
    commitTrailer(target.root, "st-f-side", "side.ts");
    git(target.root, ["checkout", "-q", "main"]);

    const report = repairLegacyUnverified(db, { apply: true, now: NOW });
    expect(report.rebound).toBe(0);
    expect(report.archived).toBe(1);
    expect(statusOf(db, "st-f-side")).toBe("cancelled");
  });
});
