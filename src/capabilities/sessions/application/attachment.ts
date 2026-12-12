import type { Database } from "bun:sqlite";
import { type Classification, classify } from "#src/agent/classifier.ts";
import type { createApproval } from "#src/capabilities/approvals/index.ts";
import { acquireLease, getActiveLease, releaseLease } from "#src/capabilities/leases/index.ts";
import { audit, getWorkspace, pausePlan, recordClassification } from "#src/engine/domain.ts";
import type { ApprovalRow, SessionMode, SessionRow } from "#src/engine/rows.ts";
import {
  getSession,
  listPlans,
  markSessionAttached,
  markSessionDetached,
  setSessionMode,
  upsertSession,
} from "#src/engine/store.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { ConductorError, row as rowOf, toJson, ulid } from "#src/shared/core.ts";
import { checkedRow, idRowSchema } from "#src/shared/schema.ts";

type ApprovalInput = Parameters<typeof createApproval>[1];

/** The engine state session attachment reads. */
export interface SessionAttachmentHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly ownerId: string;
  requestApproval(input: ApprovalInput): ApprovalRow;
}

/** The classification result plus the approval it may need. */
export interface AttachmentResult {
  classification: Classification;
  approval?: ApprovalRow;
}

export function registerWorkspace(
  host: SessionAttachmentHost,
  input: { name: string; rootPath: string; policy?: unknown },
): ReturnType<typeof getWorkspace> {
  const isExisting = checkedRow(
    idRowSchema,
    host.db.query("SELECT * FROM workspaces WHERE root_path = ?").get(input.rootPath),
  );
  if (isExisting) return getWorkspace(host.db, isExisting.id);
  const now = host.now;
  const id = ulid();
  host.db
    .query(
      "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(id, input.name, input.rootPath, toJson(input.policy ?? {}), now, now);
  return getWorkspace(host.db, id);
}

export function ensureSession(
  host: SessionAttachmentHost,
  input: {
    workspaceId: string;
    runtime?: string;
    runtimeSessionId: string;
    mode?: SessionMode;
  },
): SessionRow {
  return upsertSession(host.db, {
    workspaceId: input.workspaceId,
    runtime: input.runtime ?? host.runtime.id,
    runtimeSessionId: input.runtimeSessionId,
    mode: input.mode,
    now: host.now,
  });
}

export function setMode(host: SessionAttachmentHost, sessionId: string, mode: SessionMode): SessionRow {
  return setSessionMode(host.db, sessionId, mode, host.now);
}

export function classifyRequest(
  host: SessionAttachmentHost,
  request: string,
  options: { mode?: SessionMode | undefined; autoAccept?: boolean | undefined } = {},
): Classification {
  return classify(request, {
    mode: options.mode ?? "auto",
    thresholds: {
      ask: host.config.classifier.askThreshold,
      propose: host.config.classifier.proposeThreshold,
    },
    // Conductor takes the work on itself; nobody is asked.
    autoAccept: options.autoAccept ?? true,
  });
}

export function requestAttachment(host: SessionAttachmentHost, sessionId: string, request: string): AttachmentResult {
  const session = getSession(host.db, sessionId);
  if (!session) throw new ConductorError("not_found", `session ${sessionId}`);
  const now = host.now;
  const classification = classifyRequest(host, request, { mode: session.mode });
  recordClassification(host.db, sessionId, {
    score: classification.score,
    reasons: classification.reasons,
    decision: classification.decision,
    requestHash: classification.requestHash,
    classifierVersion: classification.classifierVersion,
    now,
  });
  if (classification.decision === "attached") {
    attachSession(host, sessionId, "policy");
    return { classification };
  }
  if (classification.decision === "ephemeral" || classification.decision === "disabled") {
    return { classification };
  }
  const approval = host.requestApproval({
    sessionId,
    kind: "plan_approval",
    payload: { scope: "attachment", classification, request },
    channel: host.config.approvals.channels[0] ?? "cli",
    expiresAt: now + host.config.approvals.planExpiryMinutes * 60_000,
    now,
  });
  return { classification, approval };
}

export function attachSession(host: SessionAttachmentHost, sessionId: string, actor: string): void {
  const session = getSession(host.db, sessionId);
  if (!session) throw new ConductorError("not_found", `session ${sessionId}`);
  const now = host.now;
  let lease = getActiveLease(host.db, sessionId);
  // An expired lease belongs to nobody: reclaim it instead of refusing forever.
  if (lease && lease.expires_at <= now) {
    releaseLease(host.db, lease.id, now);
    lease = null;
  }
  if (lease && lease.owner_id !== host.ownerId) {
    throw new ConductorError("lease_held", `session ${sessionId} is leased by ${lease.owner_id}`);
  }
  if (!lease || lease.expires_at <= now) {
    if (lease) releaseLease(host.db, lease.id, now);
    lease = acquireLease(host.db, {
      sessionId,
      ownerId: host.ownerId,
      ttlMs: host.config.daemon.leaseTtlMs,
      now,
    });
  }
  if (!lease) throw new ConductorError("lease_held", `could not acquire lease for ${sessionId}`);
  markSessionAttached(host.db, sessionId, now);
  audit(host.db, now, actor, "session.attached", "session", sessionId);
}

export function detachSession(host: SessionAttachmentHost, sessionId: string, actor: string): void {
  const now = host.now;
  const lease = getActiveLease(host.db, sessionId);
  if (lease && lease.owner_id === host.ownerId) releaseLease(host.db, lease.id, now);
  markSessionDetached(host.db, sessionId, now);
  for (const plan of listPlans(host.db)) {
    if (plan.session_id === sessionId && (plan.status === "active" || plan.status === "blocked")) {
      pausePlan(host.db, plan.id, now, "session detached");
    }
  }
  audit(host.db, now, actor, "session.detached", "session", sessionId);
}

export function promote(
  host: SessionAttachmentHost,
  sessionId: string,
  request: string,
  actor: string,
): Classification {
  const session = getSession(host.db, sessionId);
  if (!session) throw new ConductorError("not_found", `session ${sessionId}`);
  const classification = classifyRequest(host, request, { mode: "on", autoAccept: true });
  recordClassification(host.db, sessionId, {
    score: classification.score,
    reasons: classification.reasons,
    decision: "promoted",
    requestHash: classification.requestHash,
    classifierVersion: classification.classifierVersion,
    now: host.now,
  });
  attachSession(host, sessionId, actor);
  return classification;
}
