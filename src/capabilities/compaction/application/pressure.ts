import type { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordArtifact } from "#src/capabilities/artifacts/index.ts";
import { readUsage } from "#src/capabilities/models/index.ts";
import { audit } from "#src/engine/domain.ts";
import type { SessionRow } from "#src/engine/rows.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { mustExist, parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import type { Logger } from "#src/shared/logging.ts";

/** One recent run summarized for the pressure signals. */

import { z } from "zod";
import { projectSession } from "#src/capabilities/compaction/application/compaction.ts";
import { expectedCanary } from "#src/capabilities/compaction/application/compaction-canary.ts";
import {
  decideCompaction,
  type PressureSignals,
} from "#src/capabilities/compaction/application/compaction-decision.ts";
import { sessionRowSchema } from "#src/capabilities/sessions/domain/session.ts";
import { checkedRow, checkedRows, idRowSchema } from "#src/shared/schema.ts";

const pressureSignalsRowSchema = z.object({ attempt_count: z.number() });

const lastSignalRowSchema = z.object({ at: z.number().nullable() });

const runSampleSchema = z.object({
  status: z.string(),
  started_at: z.number().nullable(),
  ended_at: z.number().nullable(),
  token_usage_json: z.string().nullable(),
  summary: z.string().nullable(),
});

type RunSample = z.infer<typeof runSampleSchema>;

/** The state a context-pressure pass reads. */
export interface PressureHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly workspaceRoot: string;
  readonly logger: Logger;
  activeRunForSession(sessionId: string): { id: string } | null;
}

export async function checkContextPressure(host: PressureHost): Promise<number> {
  const sessions = checkedRows(
    sessionRowSchema,
    host.db
      .query(
        `SELECT s.* FROM sessions s
       WHERE s.attached_at IS NOT NULL AND s.detached_at IS NULL
         AND EXISTS (SELECT 1 FROM plans p WHERE p.session_id = s.id AND p.status = 'active')`,
      )
      .all(),
  );
  const ratio = host.config.continuation.contextPressureRatio;
  const now = host.now;
  let flagged = 0;
  for (const session of sessions) {
    // A runtime may expose no usage source (the T3 CLI does not). Compaction
    // still runs on degradation signals; only the fill-based handoff below
    // needs a measured limit.
    let usage: { tokens: number; limit?: number | undefined } | null = null;
    if (host.runtime.contextUsage) {
      try {
        usage = await host.runtime.contextUsage(session.runtime_session_id);
      } catch {
        continue;
      }
    }
    if (host.config.compaction.enabled) {
      const decision = decideCompaction(
        pressureSignals(host, session, usage ?? { tokens: 0, limit: 0 }, now),
        host.config.compaction,
      );
      if (decision.compact && (await compactSession(host, session, now, decision.reasons))) flagged++;
    }
    if (!usage?.limit || usage.limit <= 0) continue;
    const measured = usage.tokens / usage.limit;
    if (session.force_handoff_at !== null) continue;
    if (measured < ratio) continue;
    host.db.query("UPDATE sessions SET force_handoff_at = ?, updated_at = ? WHERE id = ?").run(now, now, session.id);
    audit(host.db, now, "system", "session.context_pressure", "session", session.id, undefined, {
      tokens: usage.tokens,
      limit: usage.limit,
      ratio,
    });
    flagged++;
  }
  return flagged;
}

/** The evidence the compaction decision is made from. */
export function pressureSignals(
  host: PressureHost,
  session: SessionRow,
  usage: { tokens: number; limit?: number | undefined },
  now: number,
): PressureSignals {
  const limit = usage.limit ?? 0;
  const fillRatio = limit > 0 ? usage.tokens / limit : 0;
  const runs = checkedRows(
    runSampleSchema,
    host.db
      .query(
        "SELECT status, started_at, ended_at, token_usage_json, summary FROM runs WHERE session_id = ? ORDER BY created_at DESC LIMIT 12",
      )
      .all(session.id),
  );
  const durationReadings = runs
    .filter((run) => run.started_at !== null && run.ended_at !== null)
    .map((run) => (run.ended_at ?? 0) - (run.started_at ?? 0));
  const median = (numbers: number[]): number => {
    if (numbers.length === 0) return 0;
    const sorted = [...numbers].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
  };
  const recent = median(durationReadings.slice(0, 5));
  const baseline = median(durationReadings.slice(5, 10));
  const latencyFactor = recent > 0 && baseline > 0 ? recent / baseline : 1;
  const hourAgo = now - 3_600_000;
  const failuresLastHour = runs.filter((run) => run.status === "failed" && (run.ended_at ?? 0) >= hourAgo).length;
  const resets = runs.filter((run) => /ECONNRESET|socket|provider error|connection/i.test(run.summary ?? "")).length;
  const growth = runs
    .filter((run) => run.token_usage_json)
    .slice(0, 5)
    .map((run) => {
      const tokens = readUsage(parseJson<Record<string, unknown>>(run.token_usage_json ?? undefined, {}));
      return tokens.input + tokens.output;
    });
  const averageGrowth = growth.length > 0 ? growth.reduce((sum, value) => sum + value, 0) / growth.length : 0;
  const openStep = checkedRow(
    pressureSignalsRowSchema,
    host.db
      .query(
        `SELECT s.attempt_count FROM steps s JOIN plans p ON p.id = s.plan_id
       WHERE p.session_id = ? AND p.status = 'active' AND s.status IN ('running','repairing','verifying','ready')
       ORDER BY s.created_at LIMIT 1`,
      )
      .get(session.id),
  );
  const lastCompacted = mustExist(
    checkedRow(
      lastSignalRowSchema,
      host.db
        .query("SELECT MAX(at) AS at FROM audit_log WHERE action = 'session.compacted' AND entity_id = ?")
        .get(session.id),
    ),
    "row",
  );
  const lastCanaryFailure = mustExist(
    checkedRow(
      lastSignalRowSchema,
      host.db
        .query("SELECT MAX(at) AS at FROM audit_log WHERE action = 'session.canary_failed' AND entity_id = ?")
        .get(session.id),
    ),
    "row",
  );
  return {
    fillRatio,
    projectedRatio: limit > 0 ? (usage.tokens + averageGrowth) / limit : 0,
    fillUnknown: limit <= 0,
    latencyFactor,
    failuresLastHour,
    resets,
    repairs: Math.max(0, (openStep?.attempt_count ?? 1) - 1),
    canaryFailed:
      lastCanaryFailure.at !== null && (lastCompacted.at === null || lastCanaryFailure.at > lastCompacted.at),
    minutesSinceLastCompaction: lastCompacted.at === null ? null : (now - lastCompacted.at) / 60_000,
  };
}

export async function compactSession(
  host: PressureHost,
  session: SessionRow,
  now = host.now,
  reasons: string[] = [],
): Promise<boolean> {
  if (host.activeRunForSession(session.id)) return false;
  const projection = projectSession(host.db, session.id, {
    keepRecentItems: host.config.compaction.keepRecentItems,
    toolResultMaxChars: host.config.compaction.toolResultMaxChars,
    proseTokens: host.config.compaction.proseTokens,
    maxSummaryPasses: host.config.compaction.maxSummaryPasses,
  });
  // Nothing gained is a no-op, not a fake compaction.
  if (projection.toolEntriesCleared === 0 && projection.tokensAfter >= projection.tokensBefore) return false;
  const dir = join(host.workspaceRoot, ".conductor", "artifacts");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${session.id}-${now}.json`);
  const content = JSON.stringify({ sessionId: session.id, ...projection }, null, 2);
  writeFileSync(path, content);
  recordArtifact(host.db, {
    kind: "compaction",
    path,
    bytes: content.length,
    sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex"),
    now,
  });
  const adapter = host.runtimes[session.runtime] ?? host.runtime;
  let compactPath: "projected" | "runtimeCompact" | "native" = "projected";
  if (host.config.compaction.strategy === "runtime" && adapter.compact) {
    const isNative = adapter.capabilities().nativeCompaction === true;
    try {
      await adapter.compact(session.runtime_session_id);
      compactPath = isNative ? "native" : "runtimeCompact";
      if (isNative) {
        audit(host.db, now, "system", "session.native_compaction", "session", session.id);
      }
    } catch (error) {
      host.logger.warn("runtime compaction failed", { error: String(error) });
    }
  }
  audit(host.db, now, "system", "session.compacted", "session", session.id, undefined, {
    tokensBefore: projection.tokensBefore,
    tokensAfter: projection.tokensAfter,
    toolEntriesCleared: projection.toolEntriesCleared,
    pass: projection.pass,
    reasons,
    path: compactPath,
  });
  const planRow = checkedRow(
    idRowSchema,
    host.db
      .query("SELECT id FROM plans WHERE session_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1")
      .get(session.id),
  );
  const expected = host.config.compaction.canary && planRow ? expectedCanary(host.db, planRow.id) : null;
  host.db
    .query(
      "UPDATE sessions SET force_handoff_at = ?, canary_pending_at = ?, canary_expected_json = ?, updated_at = ? WHERE id = ?",
    )
    .run(now, expected ? now : null, expected ? JSON.stringify(expected) : null, now, session.id);
  return true;
}
