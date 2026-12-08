#!/usr/bin/env bun
/**
 * Mutation harness: does the suite actually catch regressions?
 *
 *   bun run bench/mutation.ts
 *
 * Copies the project to a temp dir, applies one textual mutation at a time,
 * runs `bun test` there, and reports killed (tests failed) or survived (tests
 * hasPassed, which means the suite has a hole). Exits non-zero on a surviving
 * critical mutant.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface Mutation {
  id: string;
  file: string;
  find: string;
  replace: string;
  critical: boolean;
  why: string;
}

const MUTATIONS: Mutation[] = [
  {
    id: "merge-never-auto",
    file: "src/policy.ts",
    find: 'verdict.rule === "ask.merge" ||',
    replace: "",
    critical: true,
    why: "a merge would be auto-approved in all mode",
  },
  {
    id: "deny-tier",
    file: "src/policy.ts",
    find: 'if (verdict.tier === "deny") {',
    replace: "if (false) {",
    critical: true,
    why: "a default-branch push would no longer be denied",
  },
  {
    id: "classifier-score",
    file: "src/classifier.ts",
    find: "const score = clamp(rawScore, 0, 100);",
    replace: "const score = 0;",
    critical: true,
    why: "plan-based requests would all look ephemeral",
  },
  {
    id: "routing-down-check",
    file: "src/routing.ts",
    find: "if (!health.isDown(spec.model, now)) return { model: spec.model, spec, role, skippedModels };",
    replace: "return { model: spec.model, spec, role, skippedModels };",
    critical: true,
    why: "a down model would be selected anyway",
  },
  {
    id: "webhook-secret-check",
    file: "src/http.ts",
    find: 'ok = constantTimeEquals(secret, req.headers.get("x-webhook-secret"));',
    replace: "ok = true;",
    critical: true,
    why: "a wrong webhook secret would be accepted",
  },
  {
    id: "final-gate-pending",
    file: "src/domain.ts",
    find: 'const gatePending = plan.final_check_status === "pending";',
    replace: "const gatePending = false;",
    critical: true,
    why: "a plan would be done before its final gate ran",
  },
  {
    id: "lease-expiry-guard",
    file: "src/domain.ts",
    find: "if (isExisting.expires_at > input.now) return null;",
    replace: "if (false) return null;",
    critical: true,
    why: "two active leases would violate the unique index",
  },
  {
    id: "budget-check",
    file: "src/service.ts",
    find: "if (!check.ok) {",
    replace: "if (false) {",
    critical: true,
    why: "an exhausted budget would still dispatch",
  },
  {
    id: "planner-isMissing-acceptance",
    file: "src/planner.ts",
    find: "if (!Array.isArray(step.acceptance) || step.acceptance.length === 0) {",
    replace: "if (false) {",
    critical: true,
    why: "a step with no acceptance criteria would be accepted",
  },
  {
    id: "prune-throttle",
    file: "src/service.ts",
    find: "if (now - this.lastPruneAt < 60 * 60_000) return { events: 0, audit: 0 };",
    replace: "",
    critical: true,
    why: "retention would run on every tick",
  },
  {
    id: "event-indexing",
    file: "src/domain.ts",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: it matches source text
    find: 'indexFor(db, "event", id, `${input.type} ${toJson(input.payload).slice(0, 500)}`, input.now);',
    replace: "",
    critical: true,
    why: "ingested events would not be searchable",
  },
  {
    id: "heartbeat-owner",
    file: "src/domain.ts",
    find: "WHERE id = ? AND owner_id = ? AND released_at IS NULL AND expires_at > ?",
    replace: "WHERE id = ? AND (owner_id = ? OR 1 = 1) AND released_at IS NULL AND expires_at > ?",
    critical: true,
    why: "a non-owner could extend a lease",
  },
];

function main(): number {
  const root = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "conductor-mutants-"));
  const rows: { id: string; result: string; note: string }[] = [];
  try {
    for (const entry of ["src", "test", "bench", "package.json", "tsconfig.json", "conductor.json", "biome.json"]) {
      cpSync(join(root, entry), join(dir, entry), { recursive: true });
    }
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");

    const baseline = Bun.spawnSync(["bun", "test"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (baseline.exitCode !== 0) {
      console.error("the baseline suite fails in the copy; fix that first");
      console.error(baseline.stdout.toString().slice(-800));
      return 1;
    }

    let survivedCritical = 0;
    for (const mutation of MUTATIONS) {
      const path = join(dir, mutation.file);
      const original = readFileSync(path, "utf8");
      if (!original.includes(mutation.find)) {
        rows.push({ id: mutation.id, result: "MISSING", note: "mutation text not found" });
        if (mutation.critical) survivedCritical++;
        continue;
      }
      writeFileSync(path, original.replace(mutation.find, mutation.replace));
      const result = Bun.spawnSync(["bun", "test"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      writeFileSync(path, original);
      const killed = result.exitCode !== 0;
      if (!killed && mutation.critical) survivedCritical++;
      rows.push({
        id: mutation.id,
        result: killed ? "killed" : "SURVIVED",
        note: mutation.why,
      });
    }

    console.log(`\n${"mutation".padEnd(24)}${"result".padEnd(12)}why`);
    for (const row of rows) console.log(`${row.id.padEnd(24)}${row.result.padEnd(12)}${row.note}`);
    const killed = rows.filter((row) => row.result === "killed").length;
    console.log(`\n${killed}/${rows.length} mutants killed`);
    if (survivedCritical > 0) {
      console.error(`${survivedCritical} critical mutant(s) survived`);
      return 1;
    }
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

process.exit(main());
