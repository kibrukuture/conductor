import { expect, test } from "bun:test";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { runConductorCheck } from "#src/capabilities/enforcement/index.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { makeCtx, projectDir } from "#test/conductor-fixture.ts";

const CLEAN = "export const price = 3;\n";
const BAD = "export const price = JSON.parse('3') as number;\n";

function project() {
  const root = projectDir();
  const git = (...args: string[]): string => {
    const identity = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
    const run = Bun.spawnSync(["git", ...identity, "-C", root, ...args]);
    expect(run.stderr.toString() + String(run.exitCode)).toEndWith("0");
    return run.stdout.toString().trim();
  };
  const commit = (source: string): string => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "price.ts"), source);
    git("add", "-A");
    git("commit", "-qm", "work", "--allow-empty");
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "main");
  commit(CLEAN);
  const ctx = makeCtx({ root, attach: true, checkTarget: runConductorCheck });
  return { root, git, commit, ctx };
}

/** A plan whose steps are done and whose final check somebody marked as passed by hand. */
function forgedPlan({ git, commit, ctx }: ReturnType<typeof project>, source: string): string {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "prices",
    goal: "prices",
    steps: [{ key: "a", title: "A", description: "a", acceptance: [{ kind: "command", command: "true" }] }],
  });
  git("checkout", "-q", "-B", mustExist(plan.branch, "branch"));
  commit(source);
  git("checkout", "-q", "main");
  ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
  ctx.db
    .query("UPDATE plans SET status = 'active', final_check_status = 'passed', base_commit = ? WHERE id = ?")
    .run(git("rev-parse", "main"), plan.id);
  return plan.id;
}

test("a check marked as passed in the database merges nothing; the bad commit goes back to an agent", async () => {
  const shop = project();
  const planId = forgedPlan(shop, BAD);
  const mainCommit = shop.git("rev-parse", "main");
  const { conductor, db } = shop.ctx;
  expect(await conductor.finishReadyPlans()).toBe(0);
  expect(shop.git("rev-parse", "main")).toBe(mainCommit);
  expect(getPlan(db, planId)?.final_check_status).toBe("pending");
  await conductor.runFinalGates();
  expect(await conductor.finishReadyPlans()).toBe(0);
  expect(shop.git("rev-parse", "main")).toBe(mainCommit);
  const steps = checkedRows(
    z.object({ key: z.string(), description: z.string() }),
    db.query("SELECT key, description FROM steps WHERE plan_id = ? AND key LIKE 'final-repair-%'").all(planId),
  );
  expect(steps).toHaveLength(1);
  expect(steps[0]?.description).toContain("CTS-AS");
});

test("a good commit that another process checked is checked once more and then merged", async () => {
  const shop = project();
  const planId = forgedPlan(shop, "export const price = 4;\n");
  const { conductor, db } = shop.ctx;
  expect(await conductor.finishReadyPlans()).toBe(0);
  await conductor.runFinalGates();
  expect(await conductor.finishReadyPlans()).toBe(1);
  expect(getPlan(db, planId)?.finish_status).toBe("merged");
  expect(shop.git("show", "main:src/price.ts")).toContain("4");
});

test("only the owner can read Conductor's database", () => {
  const path = join(projectDir(), "conductor.db");
  openDatabase(path).close();
  expect(dirname(path)).toStartWith(tmpdir());
  expect(statSync(path).mode % 0o1000).toBe(0o600);
});
