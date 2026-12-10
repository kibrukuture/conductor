import { z } from "zod";
import { acceptanceSchema, lintAcceptance } from "#src/agent/acceptance.ts";
import { addEdges, type PlanEdgeInput, validateGraph } from "#src/capabilities/plans/application/graph/graph-store.ts";
import { createPlan } from "#src/capabilities/plans/application/plan-authoring.ts";
import type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-host.ts";
import { ConductorError, row as rowOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

const stepSchema = z.object({
  key: z.string(),
  title: z.string(),
  description: z.string(),
  acceptance: z.array(acceptanceSchema),
  dependsOn: z.array(z.string()).optional(),
});

const planSchema = z.object({
  key: z.string(),
  title: z.string(),
  goal: z.string(),
  cohort: z.string(),
  isolation: z.literal("own-worktree"),
  priority: z.number().int(),
  dependsOnPlans: z.array(z.string()),
  surfaces: z.array(z.string()),
  outcome: z.string().optional(),
  finalCheck: z.array(acceptanceSchema).optional(),
  steps: z.array(stepSchema),
});

const manifestSchema = z.object({
  program: z.string(),
  goal: z.string(),
  plans: z.array(planSchema),
});

export type ProgramManifest = z.infer<typeof manifestSchema>;
export type ManifestPlan = z.infer<typeof planSchema>;
export type ManifestStep = z.infer<typeof stepSchema>;

export type ManifestProblemKind =
  | "shape"
  | "duplicate-key"
  | "missing-dependency"
  | "cycle"
  | "no-steps"
  | "weak-acceptance"
  | "missing-live"
  | "same-surface";

export interface ManifestProblem {
  readonly kind: ManifestProblemKind;
  readonly planKeys: readonly string[];
  readonly detail: string;
}

export type ManifestParseResult =
  | { readonly ok: true; readonly manifest: ProgramManifest }
  | { readonly ok: false; readonly problems: readonly ManifestProblem[] };

const LIVE_STATE =
  /\b(plans|plan_edges|plan_claims|plan_versions|truth_events|campaigns|seats|facts|outbox|runs|edges|claims|seats|rows|counts?|events?)\b/i;

function namesLiveState(text: string): boolean {
  return LIVE_STATE.test(text);
}

/** Parses and validates the program manifest. It never creates a plan. */
export function parseManifest(input: unknown): ManifestParseResult {
  const parsed = manifestSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      problems: [
        {
          kind: "shape",
          planKeys: [],
          detail: parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "manifest"}: ${issue.message}`)
            .join("; "),
        },
      ],
    };
  }
  const manifest = parsed.data;
  const problems: ManifestProblem[] = [];
  const planKeys = new Set<string>();
  for (const plan of manifest.plans) {
    if (planKeys.has(plan.key)) {
      problems.push({ kind: "duplicate-key", planKeys: [plan.key], detail: `duplicate plan ${plan.key}` });
    }
    planKeys.add(plan.key);
  }

  const edges: PlanEdgeInput[] = [];
  for (const plan of manifest.plans) {
    for (const dependency of plan.dependsOnPlans) {
      edges.push({ fromPlanId: plan.key, toPlanId: dependency, kind: "depends_on" });
      if (!planKeys.has(dependency)) {
        problems.push({
          kind: "missing-dependency",
          planKeys: [plan.key, dependency],
          detail: `${plan.key} depends on missing ${dependency}`,
        });
      }
    }
    if (plan.steps.length === 0) {
      problems.push({ kind: "no-steps", planKeys: [plan.key], detail: `plan ${plan.key} has no steps` });
    }
    if (plan.outcome && namesLiveState(plan.outcome)) {
      const hasLiveCriterion = [...(plan.finalCheck ?? []), ...plan.steps.flatMap((step) => step.acceptance)].some(
        (criterion) => criterion.kind === "sql" || criterion.kind === "event",
      );
      if (!hasLiveCriterion) {
        problems.push({
          kind: "missing-live",
          planKeys: [plan.key],
          detail: `${plan.key}: outcome names live state but no acceptance reads the store (add sql or event)`,
        });
      }
    }
    for (const step of plan.steps) {
      const lint = lintAcceptance(step.acceptance);
      if (lint.level === "warn") {
        problems.push({
          kind: "weak-acceptance",
          planKeys: [plan.key],
          detail: `${plan.key}/${step.key}: ${lint.findings.map((finding) => finding.message).join("; ")}`,
        });
      }
    }
  }

  const graphCheck = validateGraph({ planIds: [...planKeys], edges });
  if (!graphCheck.ok) {
    for (const problem of graphCheck.problems) {
      if (problem.kind === "cycle") {
        problems.push({ kind: "cycle", planKeys: problem.planIds, detail: problem.detail });
      }
    }
  }

  for (let left = 0; left < manifest.plans.length; left++) {
    for (let right = left + 1; right < manifest.plans.length; right++) {
      const first = manifest.plans[left];
      const second = manifest.plans[right];
      if (!first || !second) continue;
      const overlappingSurfaces = first.surfaces.filter((surface) => second.surfaces.includes(surface));
      if (overlappingSurfaces.length === 0) continue;
      const hasEdge = first.dependsOnPlans.includes(second.key) || second.dependsOnPlans.includes(first.key);
      if (!hasEdge) {
        problems.push({
          kind: "same-surface",
          planKeys: [first.key, second.key],
          detail: `${first.key} and ${second.key} share ${overlappingSurfaces.join(", ")} without an edge`,
        });
      }
    }
  }

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, manifest };
}

export interface ManifestCreateInput {
  readonly campaignId: string;
  readonly sessionId: string;
  readonly manifest: unknown;
}

export interface ManifestCreatedPlan {
  readonly key: string;
  readonly planId: string;
}

export interface ManifestCreateResult {
  readonly created: readonly ManifestCreatedPlan[];
  readonly skipped: readonly ManifestCreatedPlan[];
}

/** Creates every draft and edge in one transaction, idempotent by contract key. */
export function createManifest(host: PlanLifecycleHost, input: ManifestCreateInput): ManifestCreateResult {
  const parsed = parseManifest(input.manifest);
  if (!parsed.ok) {
    throw new ConductorError("invalid_input", "the manifest was rejected", parsed.problems);
  }
  return tx(host.db, () => {
    const createdPlans: ManifestCreatedPlan[] = [];
    const skippedPlans: ManifestCreatedPlan[] = [];
    const planIds = new Map<string, string>();
    for (const plan of parsed.manifest.plans) {
      const existingPlan = rowOf<{ id: string }>(
        host.db
          .query("SELECT id FROM plans WHERE campaign_id = ? AND contract_key = ?")
          .get(input.campaignId, plan.key),
      );
      if (existingPlan) {
        skippedPlans.push({ key: plan.key, planId: existingPlan.id });
        planIds.set(plan.key, existingPlan.id);
        continue;
      }
      const created = createPlan(host, {
        sessionId: input.sessionId,
        title: plan.title,
        goal: plan.goal,
        steps: plan.steps,
        finalCheck: plan.finalCheck,
        campaignId: input.campaignId,
        contractKey: plan.key,
        surfaces: plan.surfaces,
        ...(plan.outcome ? { outcome: plan.outcome } : {}),
        author: "manifest",
      });
      host.db
        .query("UPDATE plans SET cohort = ?, graph_priority = ?, isolation = ? WHERE id = ?")
        .run(plan.cohort, plan.priority, plan.isolation, created.id);
      createdPlans.push({ key: plan.key, planId: created.id });
      planIds.set(plan.key, created.id);
    }

    const edges: PlanEdgeInput[] = [];
    for (const plan of parsed.manifest.plans) {
      for (const dependency of plan.dependsOnPlans) {
        const fromPlanId = planIds.get(plan.key);
        const toPlanId = planIds.get(dependency);
        if (fromPlanId && toPlanId) edges.push({ fromPlanId, toPlanId, kind: "depends_on" });
      }
    }
    addEdges(host.db, { campaignId: input.campaignId, edges, now: host.now });
    return { created: createdPlans, skipped: skippedPlans };
  });
}
