import { Database } from "bun:sqlite";
import { defaultDatabasePath } from "#src/shared/state-dir.ts";

/**
 * One-time live proof for the unverified repair. Read-only: it opens the
 * database without migrations and asserts the accepted end state.
 */

const DB_PATH = defaultDatabasePath(process.cwd());
const ARCHIVED_PLANS = [
  "01M97TENSDP0WCTJWVQZRSETZH",
  "01M98E3YGZ0C0QZKPTXPS2KJ2F",
  "01M98EB8PG2S863Z2MBCB8SR2K",
  "01M98M8KMRX3MNQCD41WVYSB5K",
  "01M98QTPGZG3XCPETRP3EYD7R9",
  "01M994RWTC1BHP5GVGC8V1Q8PS",
  "01M994TGC179H8ZP8YFS44H83V",
  "01M99RW4ZZF2PSCG71QYNG04BX",
];
const PAUSED_PLAN = "01M97S34MZ4CZ14RJAHW1J1CYC";
const REBIND_PLANS = ["01M98QTPGZG3XCPETRP3EYD7R9", "01M99RW4ZZF2PSCG71QYNG04BX"];

const db = new Database(DB_PATH, { readonly: true });
const failures: string[] = [];
function expectTrue(isOk: boolean, message: string): void {
  if (!isOk) failures.push(message);
}
function countOf(sql: string, ...params: (string | number)[]): number {
  const row = db.query<{ n: number }, (string | number)[]>(sql).get(...params);
  return row?.n ?? 0;
}

const unverifiedCount = countOf("SELECT COUNT(*) AS n FROM steps WHERE status = 'unverified'");
expectTrue(unverifiedCount === 0, `unverified is ${unverifiedCount}, expected 0`);
const legacyCount = countOf("SELECT COUNT(*) AS n FROM steps WHERE stale_reason = 'legacy_unbound'");
expectTrue(legacyCount === 76, `legacy_unbound is ${legacyCount}, expected 76`);
const legacyDone = countOf(
  "SELECT COUNT(*) AS n FROM steps WHERE stale_reason = 'legacy_unbound' AND status = 'done'",
);
expectTrue(legacyDone === 0, `legacy_unbound has ${legacyDone} done steps, expected 0`);
const legacyCancelled = countOf(
  "SELECT COUNT(*) AS n FROM steps WHERE stale_reason = 'legacy_unbound' AND status = 'cancelled'",
);
expectTrue(legacyCancelled === 76, `legacy_unbound has ${legacyCancelled} cancelled steps, expected 76`);

const placeholders = REBIND_PLANS.map(() => "?").join(", ");
const rebindSteps = db
  .query<
    { id: string; plan_id: string; key: string; result_commit: string },
    string[]
  >(
    `SELECT s.id, s.plan_id, s.key, r.result_commit FROM steps s
     JOIN runs r ON r.id = (SELECT id FROM runs WHERE step_id = s.id AND status = 'succeeded'
                            ORDER BY attempt DESC, created_at DESC LIMIT 1)
     WHERE s.plan_id IN (${placeholders}) AND s.status = 'done' AND r.result_commit IS NOT NULL
     ORDER BY s.plan_id, s.key`,
  )
  .all(...REBIND_PLANS);
expectTrue(rebindSteps.length === 14, `rebound steps is ${rebindSteps.length}, expected 14`);
for (const step of rebindSteps) {
  const gitRun = Bun.spawnSync(["git", "merge-base", "--is-ancestor", step.result_commit, "HEAD"], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  expectTrue(gitRun.exitCode === 0, `rebind commit ${step.result_commit} for ${step.key} is not an ancestor of HEAD`);
}

const paused = db
  .query<{ status: string }, string[]>("SELECT status FROM plans WHERE id = ?")
  .get(PAUSED_PLAN);
expectTrue(paused?.status === "paused", `paused plan is ${paused?.status ?? "missing"}, expected paused`);
for (const planId of ARCHIVED_PLANS) {
  const plan = db.query<{ status: string }, string[]>("SELECT status FROM plans WHERE id = ?").get(planId);
  expectTrue(plan?.status === "cancelled", `plan ${planId} is ${plan?.status ?? "missing"}, expected cancelled`);
}

const baseNullDone = countOf(
  "SELECT COUNT(*) AS n FROM plans WHERE parent_plan_id IS NULL AND base_commit IS NULL AND status = 'done'",
);
expectTrue(baseNullDone === 0, `${baseNullDone} top-level plans are done with no base commit`);

const doneCount = countOf("SELECT COUNT(*) AS n FROM steps WHERE status = 'done'");
const cancelledCount = countOf("SELECT COUNT(*) AS n FROM steps WHERE status = 'cancelled'");
console.log(
  JSON.stringify(
    {
      unverifiedCount,
      legacyCount,
      legacyCancelled,
      doneCount,
      cancelledCount,
      reboundCount: rebindSteps.length,
      paused: paused?.status ?? "missing",
      baseNullDone,
      failures,
    },
    null,
    2,
  ),
);
db.close();
if (failures.length > 0) process.exit(1);
