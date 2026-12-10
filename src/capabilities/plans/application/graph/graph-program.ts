import {
  type ManifestCreatedPlan,
  type ProgramManifest,
  parseManifest,
} from "#src/capabilities/plans/application/graph/graph-manifest.ts";
import { addEdges, type PlanEdgeInput } from "#src/capabilities/plans/application/graph/graph-store.ts";
import { createPlan } from "#src/capabilities/plans/application/plan-authoring.ts";
import type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-host.ts";
import { ConductorError, hashString, isRecord, row as rowOf, toJson, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

export interface ProgramCreateInput {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly manifest: unknown;
  /** A changed manifest is a conflict unless the caller confirms the upgrade. */
  readonly upgrade?: boolean;
}

export interface ProgramCreateResult {
  readonly campaignId: string;
  readonly manifestId: string;
  readonly version: number;
  readonly hash: string;
  readonly changed: boolean;
  readonly created: readonly ManifestCreatedPlan[];
  readonly adopted: readonly ManifestCreatedPlan[];
  readonly edges: number;
  readonly claims: number;
}

interface ManifestRow {
  readonly id: string;
  readonly version: number;
  readonly hash: string;
}

interface PlanIdRow {
  readonly id: string;
}

function canonical(input: unknown): string {
  if (Array.isArray(input)) return `[${input.map((entry) => canonical(entry)).join(",")}]`;
  if (isRecord(input)) {
    const keys = Object.keys(input).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(input[key])}`).join(",")}}`;
  }
  return JSON.stringify(input);
}

/** One stable hash for the whole program; the manifest row is keyed by it. */
export function manifestHash(manifest: unknown): string {
  return hashString(canonical(manifest));
}

function findCampaign(db: PlanLifecycleHost["db"], workspaceId: string, program: string): string | null {
  return (
    rowOf<{ id: string }>(
      db.query("SELECT id FROM campaigns WHERE workspace_id = ? AND program = ?").get(workspaceId, program),
    )?.id ?? null
  );
}

function ensureCampaign(host: PlanLifecycleHost, input: ProgramCreateInput, manifest: ProgramManifest): string {
  const existing = findCampaign(host.db, input.workspaceId, manifest.program);
  if (existing) {
    host.db
      .query("UPDATE campaigns SET goal = ?, mode = 'graph', updated_at = ? WHERE id = ?")
      .run(manifest.goal, host.now, existing);
    return existing;
  }
  const id = ulid(host.now);
  host.db
    .query(
      `INSERT INTO campaigns
       (id, workspace_id, session_id, goal, status, max_plans, started_at, mode, program, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', 1000, ?, 'graph', ?, ?, ?)`,
    )
    .run(id, input.workspaceId, input.sessionId, manifest.goal, host.now, manifest.program, host.now, host.now);
  return id;
}

function ensurePlan(
  host: PlanLifecycleHost,
  input: ProgramCreateInput,
  campaignId: string,
  plan: ProgramManifest["plans"][number],
): { planId: string; adopted: boolean } {
  const byKey = rowOf<PlanIdRow>(
    host.db.query("SELECT id FROM plans WHERE campaign_id = ? AND contract_key = ?").get(campaignId, plan.key),
  );
  const byTitle =
    byKey ??
    rowOf<PlanIdRow>(
      host.db
        .query("SELECT id FROM plans WHERE campaign_id = ? AND title = ? ORDER BY created_at, id LIMIT 1")
        .get(campaignId, plan.title),
    );
  if (byTitle) {
    host.db
      .query(
        `UPDATE plans SET campaign_id = ?, contract_key = ?, cohort = ?, graph_priority = ?, isolation = ?,
           surfaces_json = ?, outcome_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        campaignId,
        plan.key,
        plan.cohort,
        plan.priority,
        plan.isolation,
        toJson(plan.surfaces),
        plan.outcome ? toJson({ text: plan.outcome }) : null,
        host.now,
        byTitle.id,
      );
    return { planId: byTitle.id, adopted: byKey === null };
  }
  const createdPlan = createPlan(host, {
    sessionId: input.sessionId,
    title: plan.title,
    goal: plan.goal,
    steps: plan.steps,
    finalCheck: plan.finalCheck,
    campaignId,
    contractKey: plan.key,
    surfaces: plan.surfaces,
    ...(plan.outcome ? { outcome: plan.outcome } : {}),
    author: "manifest",
  });
  host.db
    .query("UPDATE plans SET cohort = ?, graph_priority = ?, isolation = ? WHERE id = ?")
    .run(plan.cohort, plan.priority, plan.isolation, createdPlan.id);
  return { planId: createdPlan.id, adopted: false };
}

function declareClaims(
  host: PlanLifecycleHost,
  campaignId: string,
  planId: string,
  surfaces: readonly string[],
): number {
  const declareClaim = host.db.query(
    `INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at, released_at)
     VALUES (?, ?, ?, ?, 'path', ?, ?)
     ON CONFLICT(plan_id, surface, kind) DO UPDATE SET
       campaign_id = excluded.campaign_id, created_at = excluded.created_at, released_at = excluded.released_at`,
  );
  let declared = 0;
  for (const surface of surfaces) {
    // A claim is reserved at admission. The manifest only declares it, so the
    // row is recorded released and can never block another plan's reservation.
    declareClaim.run(ulid(host.now), planId, campaignId, surface, host.now, host.now);
    declared += 1;
  }
  return declared;
}

/**
 * Creates a whole program in one BEGIN IMMEDIATE transaction: the campaign by
 * (workspace, program) with mode graph, every plan by key then title, every
 * dependency edge, every declared claim and the manifest hash. The same hash is
 * a no-op; a different hash is a conflict unless `upgrade` is set.
 */
export function createProgram(host: PlanLifecycleHost, input: ProgramCreateInput): ProgramCreateResult {
  const parsed = parseManifest(input.manifest);
  if (!parsed.ok) throw new ConductorError("invalid_input", "the manifest was rejected", parsed.problems);
  const manifest = parsed.manifest;
  const hash = manifestHash(manifest);
  return tx(host.db, () => {
    const sameManifest = rowOf<ManifestRow>(
      host.db
        .query("SELECT id, version, hash FROM program_manifests WHERE program = ? AND hash = ?")
        .get(manifest.program, hash),
    );
    if (sameManifest) {
      const campaignId = findCampaign(host.db, input.workspaceId, manifest.program);
      if (!campaignId) throw new ConductorError("conflict", `manifest ${manifest.program} has no campaign`);
      return {
        campaignId,
        manifestId: sameManifest.id,
        version: sameManifest.version,
        hash,
        changed: false,
        created: [],
        adopted: [],
        edges: 0,
        claims: 0,
      };
    }
    const latestManifest = rowOf<ManifestRow>(
      host.db
        .query("SELECT id, version, hash FROM program_manifests WHERE program = ? ORDER BY version DESC LIMIT 1")
        .get(manifest.program),
    );
    if (latestManifest && input.upgrade !== true) {
      throw new ConductorError(
        "conflict",
        `program ${manifest.program} already has manifest ${latestManifest.hash}; pass --upgrade to replace it`,
      );
    }

    const campaignId = ensureCampaign(host, input, manifest);
    const planIds = new Map<string, string>();
    const createdPlans: ManifestCreatedPlan[] = [];
    const adoptedPlans: ManifestCreatedPlan[] = [];
    for (const plan of manifest.plans) {
      const planBinding = ensurePlan(host, input, campaignId, plan);
      planIds.set(plan.key, planBinding.planId);
      (planBinding.adopted ? adoptedPlans : createdPlans).push({ key: plan.key, planId: planBinding.planId });
    }

    const edges: PlanEdgeInput[] = [];
    for (const plan of manifest.plans) {
      const fromPlanId = planIds.get(plan.key);
      for (const dependency of plan.dependsOnPlans) {
        const toPlanId = planIds.get(dependency);
        if (fromPlanId && toPlanId) edges.push({ fromPlanId, toPlanId, kind: "depends_on" });
      }
    }
    const edgeCount = addEdges(host.db, { campaignId, edges, now: host.now });

    let claimCount = 0;
    for (const plan of manifest.plans) {
      const planId = planIds.get(plan.key);
      if (planId) claimCount += declareClaims(host, campaignId, planId, plan.surfaces);
    }

    const version = (latestManifest?.version ?? 0) + 1;
    const manifestId = ulid(host.now);
    host.db
      .query(
        `INSERT INTO program_manifests (id, program, version, hash, manifest_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(manifestId, manifest.program, version, hash, toJson(manifest), host.now, host.now);
    return {
      campaignId,
      manifestId,
      version,
      hash,
      changed: true,
      created: createdPlans,
      adopted: adoptedPlans,
      edges: edgeCount,
      claims: claimCount,
    };
  });
}
