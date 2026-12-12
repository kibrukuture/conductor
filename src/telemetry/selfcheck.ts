import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { expireApprovals } from "#src/capabilities/approvals/index.ts";
import { expireLeases } from "#src/capabilities/leases/index.ts";
import { recoverOutbox } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import { checkT3Cli, recordT3CliCheck } from "#src/runtime/t3-cli-contract.ts";
import { ConductorError, mustExist, row as rowOf } from "#src/shared/core.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { legacyStateDir, workspaceStateDir } from "#src/shared/state-dir.ts";

const selfCheckRowSchema = z.object({ integrity_check: z.string() });

const selfCheckSessionRowSchema = z.object({ runtime_session_id: z.string() });

export interface CheckResult {
  name: string;
  status: "ok" | "fixed" | "blocked";
  detail: string;
}

export function daemonLockPath(workspaceRoot: string): string {
  return join(workspaceStateDir(workspaceRoot), "daemon.lock");
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * One daemon per workspace. A second one would compete for the lease and could
 * drive with stale in-memory state, which is exactly what happened before.
 */
export function acquireDaemonLock(workspaceRoot: string): { release(): void } {
  const path = daemonLockPath(workspaceRoot);
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, "utf8").trim());
    if (pid !== process.pid && isPidAlive(pid)) {
      throw new ConductorError("conflict", `another conductor daemon is already running (pid ${pid})`);
    }
  }
  writeFileSync(path, String(process.pid));
  return {
    release: () => {
      try {
        if (readFileSync(path, "utf8").trim() === String(process.pid)) rmSync(path, { force: true });
      } catch {
        // already gone
      }
    },
  };
}

/**
 * Checks everything the conductor owns and repairs what is safe to repair.
 * Returns one row per area so a failure anywhere is visible, not just the first.
 */
export function selfCheck(conductor: Conductor, options: { fix?: boolean } = {}): CheckResult[] {
  const fix = options.fix ?? true;
  const db = conductor.db;
  const now = conductor.clock.now();
  const checks: CheckResult[] = [];
  const report = (name: string, isBroken: boolean, detail: string, repair?: () => string) => {
    if (!isBroken) {
      checks.push({ name, status: "ok", detail });
      return;
    }
    if (fix && repair) {
      checks.push({ name, status: "fixed", detail: `${detail}: ${repair()}` });
      return;
    }
    checks.push({ name, status: "blocked", detail });
  };

  const integrity = mustExist(
    checkedRow(selfCheckRowSchema, db.query("PRAGMA integrity_check").get()),
    "row",
  ).integrity_check;
  report("database integrity", integrity !== "ok", integrity);

  const lockPath = daemonLockPath(conductor.workspaceRoot);
  if (existsSync(lockPath)) {
    const pid = Number(readFileSync(lockPath, "utf8").trim());
    report("daemon lock", !isPidAlive(pid), `pid ${pid}`, () => {
      rmSync(lockPath, { force: true });
      return "stale lock removed";
    });
  } else {
    checks.push({ name: "daemon lock", status: "ok", detail: "no lock held" });
  }

  // State left in the project from before LOCK-1 is never read, but the agent
  // can still read it there. It is reported, never deleted automatically.
  const leftInProject = ["conductor.db", "token", "KILL"].filter((name) =>
    existsSync(join(legacyStateDir(conductor.workspaceRoot), name)),
  );
  report(
    "state in project",
    leftInProject.length > 0,
    leftInProject.length > 0
      ? `${leftInProject.join(", ")} still in ${legacyStateDir(conductor.workspaceRoot)} (never read; delete after checking)`
      : "no Conductor state inside the project",
  );

  const expiredLeases = mustExist(
    checkedRow(
      countRowSchema,
      db.query("SELECT COUNT(*) AS n FROM leases WHERE released_at IS NULL AND expires_at <= ?").get(now),
    ),
    "row",
  ).n;
  report("leases", expiredLeases > 0, `${expiredLeases} expired`, () => {
    expireLeases(db, now);
    return "released";
  });

  const hungRuns = mustExist(
    checkedRow(
      countRowSchema,
      db
        .query(
          "SELECT COUNT(*) AS n FROM runs WHERE status IN ('running','queued') AND started_at IS NOT NULL AND started_at <= ?",
        )
        .get(now - conductor.config.daemon.stallMs),
    ),
    "row",
  ).n;
  report("in-flight runs", hungRuns > 0, `${hungRuns} older than the stall window`, () => {
    db.query(
      "UPDATE runs SET status = 'uncertain', ended_at = NULL, updated_at = ? WHERE status IN ('running','queued') AND started_at <= ?",
    ).run(now, now - conductor.config.daemon.stallMs);
    return "marked uncertain (never succeeded)";
  });

  const orphaned = mustExist(
    checkedRow(
      countRowSchema,
      db
        .query(
          `SELECT COUNT(*) AS n FROM steps s WHERE s.status = 'running'
         AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.step_id = s.id AND r.status IN ('queued','running','uncertain'))`,
        )
        .get(),
    ),
    "row",
  ).n;
  report("orphaned steps", orphaned > 0, `${orphaned} running with no live run`, () => {
    conductor.reconcileOrphanedSteps();
    return "repaired or blocked";
  });

  const blockedWithWork = mustExist(
    checkedRow(
      countRowSchema,
      db
        .query(
          `SELECT COUNT(DISTINCT p.id) AS n FROM plans p JOIN steps s ON s.plan_id = p.id
         WHERE p.status = 'blocked' AND s.status IN ('ready','repairing')`,
        )
        .get(),
    ),
    "row",
  ).n;
  report("blocked plans with ready work", blockedWithWork > 0, `${blockedWithWork} plan(s)`, () => {
    db.query(
      "UPDATE plans SET status = 'active', updated_at = ? WHERE status = 'blocked' AND id IN (SELECT plan_id FROM steps WHERE status IN ('ready','repairing'))",
    ).run(now);
    return "reactivated";
  });

  const staleRequests = mustExist(
    checkedRow(
      countRowSchema,
      db
        .query("SELECT COUNT(*) AS n FROM planning_requests WHERE status = 'pending' AND created_at < ?")
        .get(now - 3_600_000),
    ),
    "row",
  ).n;
  report("stale planning requests", staleRequests > 0, `${staleRequests} pending for over an hour`, () => {
    db.query(
      "UPDATE planning_requests SET status = 'cancelled', error = 'stale: no reply', updated_at = ? WHERE status = 'pending' AND created_at < ?",
    ).run(now, now - 3_600_000);
    return "cancelled";
  });

  const expiredApprovals = mustExist(
    checkedRow(
      countRowSchema,
      db.query("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expires_at <= ?").get(now),
    ),
    "row",
  ).n;
  report("approvals", expiredApprovals > 0, `${expiredApprovals} expired`, () => {
    expireApprovals(db, now);
    return "expired";
  });

  const lockedOutbox = mustExist(
    checkedRow(
      countRowSchema,
      db.query("SELECT COUNT(*) AS n FROM outbox WHERE status = 'processing' AND locked_until <= ?").get(now),
    ),
    "row",
  ).n;
  report("outbox locks", lockedOutbox > 0, `${lockedOutbox} stale`, () => {
    recoverOutbox(db, now);
    return "recovered";
  });

  const cooledModels = mustExist(
    checkedRow(
      countRowSchema,
      db
        .query("SELECT COUNT(*) AS n FROM model_health WHERE cooldown_until IS NOT NULL AND cooldown_until <= ?")
        .get(now),
    ),
    "row",
  ).n;
  report("model cooldowns", cooledModels > 0, `${cooledModels} expired`, () => {
    db.query(
      "UPDATE model_health SET cooldown_until = NULL, failures = 0 WHERE cooldown_until IS NOT NULL AND cooldown_until <= ?",
    ).run(now);
    return "cleared";
  });

  const exhausted = mustExist(
    checkedRow(
      countRowSchema,
      db
        .query(
          "SELECT COUNT(*) AS n FROM steps WHERE status IN ('ready','repairing') AND attempt_count >= max_attempts",
        )
        .get(),
    ),
    "row",
  ).n;
  report("attempt budgets", exhausted > 0, `${exhausted} ready step(s) with no attempt left`, () => {
    db.query(
      "UPDATE steps SET max_attempts = attempt_count + 1 WHERE status IN ('ready','repairing') AND attempt_count >= max_attempts",
    ).run();
    return "one attempt restored";
  });

  if (conductor.runtime.id === "t3code") {
    const t3Thread = checkedRow(
      selfCheckSessionRowSchema,
      db
        .query(
          "SELECT runtime_session_id FROM sessions WHERE runtime = 't3code' AND attached_at IS NOT NULL AND detached_at IS NULL LIMIT 1",
        )
        .get(),
    );
    const t3Check = checkT3Cli({ now, threadId: t3Thread?.runtime_session_id ?? null });
    recordT3CliCheck(db, t3Check, now);
    const isBroken = t3Check.version === null || !t3Check.isJsonOk || t3Check.threadId === null;
    report(
      "t3 cli contract",
      isBroken,
      t3Check.threadId === null
        ? "no attached t3 thread to probe the JSON contract"
        : (t3Check.error ?? `version ${t3Check.version ?? "unknown"}, json ${t3Check.isJsonOk}`),
    );
  }
  checks.push({
    name: "kill switch",
    status: conductor.isKilled() ? "blocked" : "ok",
    detail: conductor.isKilled() ? "engaged" : "clear",
  });
  return checks;
}
