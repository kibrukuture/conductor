import { z } from "zod";
import { acceptanceSchema, lintAcceptance } from "#src/agent/acceptance.ts";
import type { PlanEdgeInput } from "#src/capabilities/plans/application/graph-store.ts";
import { validateGraph } from "#src/capabilities/plans/application/graph-store.ts";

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
  | "same-surface";

export interface ManifestProblem {
  readonly kind: ManifestProblemKind;
  readonly planKeys: readonly string[];
  readonly detail: string;
}

export type ManifestParseResult =
  | { readonly ok: true; readonly manifest: ProgramManifest }
  | { readonly ok: false; readonly problems: readonly ManifestProblem[] };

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
