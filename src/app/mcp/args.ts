import { z } from "zod";
import { acceptanceSchema, decodeAcceptance } from "#src/agent/acceptance.ts";
import type { PlanProposal, ProposedStep } from "#src/agent/planner.ts";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import type { StepInput } from "#src/capabilities/plans/domain/plan.ts";
import { ConductorError, isOneOf } from "#src/shared/core.ts";

/**
 * Tool arguments arrive as untyped JSON. These helpers narrow at that boundary
 * instead of asserting, so a wrong type from a client is rejected rather than
 * passed on as if it were correct.
 */

export function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const candidate = args[key];
  return typeof candidate === "string" ? candidate : undefined;
}

export function oneOfArg<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowedOptions: readonly T[],
): T | undefined {
  const candidate = args[key];
  return isOneOf(candidate, allowedOptions) ? candidate : undefined;
}

export function stringRecordArg(args: Record<string, unknown>, key: string): Record<string, string> | undefined {
  const candidate = args[key];
  if (candidate === undefined) return undefined;
  const parsed = recordSchema.safeParse(candidate);
  if (!parsed.success) throw new ConductorError("invalid_input", `${key} must be an object of strings`);
  return parsed.data;
}

const recordSchema = z.record(z.string(), z.string());

const delegateSchema = z.object({
  title: z.string(),
  goal: z.string(),
  steps: z.array(z.lazy(() => stepSchema)),
  kind: z.enum(["explore", "review", "implement", "test"]).optional(),
  tier: z.enum(["small", "standard", "large"]).optional(),
});

const stepSchema: z.ZodType<StepInput> = z.lazy(() =>
  z.object({
    key: z.string(),
    title: z.string(),
    description: z.string(),
    acceptance: z.array(acceptanceSchema).optional(),
    dependsOn: z.array(z.string()).optional(),
    priority: z.number().optional(),
    maxAttempts: z.number().optional(),
    model: z.string().optional(),
    runtime: z.string().optional(),
    delegate: delegateSchema.optional(),
    verifyWith: z.object({ rubric: z.string(), maxAttempts: z.number().optional() }).optional(),
  }),
);

export function stepInputsArg(args: Record<string, unknown>, key: string): StepInput[] | undefined {
  const candidate = args[key];
  if (candidate === undefined) return undefined;
  const parsed = z.array(stepSchema).safeParse(candidate);
  if (!parsed.success) throw new ConductorError("invalid_input", `${key} must be an array of steps`);
  return parsed.data;
}

export function mountsArg(
  args: Record<string, unknown>,
  key: string,
): { source: string; target: string }[] | undefined {
  const candidate = args[key];
  if (candidate === undefined) return undefined;
  const parsed = z.array(z.object({ source: z.string(), target: z.string() })).safeParse(candidate);
  if (!parsed.success) throw new ConductorError("invalid_input", `${key} must be an array of mounts`);
  return parsed.data;
}

const lintStepSchema = z.object({
  key: z.string().optional(),
  description: z.string().optional(),
  acceptance: z.array(acceptanceSchema).optional(),
});

export function lintStepsArg(
  args: Record<string, unknown>,
  key: string,
): { key?: string | undefined; description?: string | undefined; acceptance?: unknown[] | undefined }[] {
  const candidate = args[key] ?? [];
  const parsed = z.array(lintStepSchema).safeParse(candidate);
  if (!parsed.success) throw new ConductorError("invalid_input", `${key} must be an array of steps`);
  return parsed.data;
}

const proposedStepSchema: z.ZodType<ProposedStep> = z.lazy(() =>
  z.object({
    key: z.string(),
    title: z.string(),
    description: z.string(),
    acceptance: z.array(acceptanceSchema),
    dependsOn: z.array(z.string()).optional(),
    priority: z.number().optional(),
    maxAttempts: z.number().optional(),
    model: z.string().optional(),
    runtime: z.string().optional(),
    delegate: delegateSchema.optional(),
    verifyWith: z.object({ rubric: z.string(), maxAttempts: z.number().optional() }).optional(),
  }),
);

const proposalSchema: z.ZodType<PlanProposal> = z.object({
  title: z.string(),
  goal: z.string(),
  steps: z.array(proposedStepSchema),
});

export function proposalArg(args: Record<string, unknown>, key: string): PlanProposal | undefined {
  const candidate = args[key];
  if (candidate === undefined) return undefined;
  const parsed = proposalSchema.safeParse(candidate);
  if (!parsed.success) throw new ConductorError("invalid_input", `${key} must be a plan proposal`);
  return parsed.data;
}

export function acceptanceArg(args: Record<string, unknown>, key: string): AcceptanceCriterion[] | undefined {
  const candidate = args[key];
  if (candidate === undefined) return undefined;
  const criteria = decodeAcceptance(candidate);
  if (criteria === null) throw new ConductorError("invalid_input", `${key} must be an array of criteria`);
  return criteria;
}
