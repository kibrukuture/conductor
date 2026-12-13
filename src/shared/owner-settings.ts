import { z } from "zod";
import { jsonShape } from "#src/shared/schema.ts";

/**
 * Everything an owner can set: only what Conductor cannot know by itself.
 * Nothing here can make a check weaker, and a name that is not listed is an
 * error, so a mistyped or removed setting never looks as if it worked.
 */

const budgetLimitsSchema = z.strictObject({
  maxTokens: z.number().exactOptional(),
  maxMinutes: z.number().exactOptional(),
  maxAttempts: z.number().exactOptional(),
  maxConcurrent: z.number().exactOptional(),
});

export type BudgetLimits = z.infer<typeof budgetLimitsSchema>;

/** One model service. A key never goes through here: a proxy on this machine holds it. */
const openCodeProviderSchema = z.strictObject({
  id: z.string(),
  package: z.string().exactOptional(),
  baseUrl: z.url(),
  contextLimit: z.number(),
  outputLimit: z.number(),
  /** Set when the model is known to read pictures. */
  images: z.boolean().exactOptional(),
});

export type OpenCodeProvider = z.infer<typeof openCodeProviderSchema>;

const openCodeSettingsSchema = z
  .strictObject({
    /** The OpenCode program: a name on the PATH or a full path. */
    bin: z.string(),
    /** `provider/model`, for example `subq/subq-savant-1.4`. */
    model: z.string(),
    /** The one model service the agent may use. */
    provider: openCodeProviderSchema,
    /** Services used before, so the owner can go back to their models. */
    otherProviders: z.array(openCodeProviderSchema).exactOptional(),
  })
  .refine(({ model, provider }) => model.startsWith(`${provider.id}/`), "the model must belong to the provider");

export type OpenCodeSettings = z.infer<typeof openCodeSettingsSchema>;

const modelListSchema = z.array(
  z.union([
    z.string(),
    z.strictObject({
      model: z.string(),
      provider: z.string().exactOptional(),
      instanceId: z.string().exactOptional(),
      variant: z.string().exactOptional(),
    }),
  ]),
);

const runtimeSchema = z.strictObject({
  /** Conductor starts this program itself, in a sandbox. There is no other way to run an agent. */
  id: z.literal("opencode").default("opencode"),
  opencode: openCodeSettingsSchema.exactOptional(),
});

const modelsSchema = z.strictObject({
  /** Per role an ordered list of models: one that fails rests, and the next is used. */
  roles: z
    .strictObject({
      plan: modelListSchema.default([]),
      execute: modelListSchema.default([]),
      review: modelListSchema.default([]),
    })
    .prefault({}),
  /** Dollars per million tokens, per model. */
  prices: z.record(z.string(), z.strictObject({ inputPerMTok: z.number(), outputPerMTok: z.number() })).default({}),
});

/** Limits an owner changes one at a time; the others keep their default. */
function limitsWith(defaults: Required<BudgetLimits>) {
  return z
    .strictObject({
      maxTokens: z.number().default(defaults.maxTokens),
      maxMinutes: z.number().default(defaults.maxMinutes),
      maxAttempts: z.number().default(defaults.maxAttempts),
      maxConcurrent: z.number().default(defaults.maxConcurrent),
    })
    .prefault({});
}

const budgetsSchema = z.strictObject({
  workspace: limitsWith({ maxTokens: 4_000_000, maxMinutes: 480, maxAttempts: 500, maxConcurrent: 2 }),
  plan: budgetLimitsSchema.exactOptional(),
  day: limitsWith({ maxTokens: 4_000_000, maxMinutes: 720, maxAttempts: 1000, maxConcurrent: 2 }),
});

export interface Budgets {
  readonly workspace?: BudgetLimits;
  readonly plan?: BudgetLimits;
  readonly day?: BudgetLimits;
}

const notificationsSchema = z.strictObject({
  /** `plan` sounds when a plan finishes, `turn` on every run too. */
  sound: z.enum(["none", "turn", "plan"]).default("none"),
  channels: z.array(z.string()).default(["cli"]),
  /** Any address that takes JSON, such as a relay or a Slack workflow. */
  httpUrl: z.string().exactOptional(),
  httpToken: z.string().exactOptional(),
  slackToken: z.string().exactOptional(),
  slackChannel: z.string().exactOptional(),
});

const integrationSchema = z.strictObject({
  enabled: z.boolean(),
  options: z.record(z.string(), jsonShape).exactOptional(),
  writeBack: z.boolean().exactOptional(),
});

export const ownerSettingsSchema = z.strictObject({
  workspaceRoot: z.string().exactOptional(),
  databasePath: z.string().exactOptional(),
  /** Named databases served by one process: name to SQLite path. */
  databases: z.record(z.string(), z.string()).default({}),
  runtime: runtimeSchema.prefault({}),
  models: modelsSchema.prefault({}),
  budgets: budgetsSchema.prefault({}),
  notifications: notificationsSchema.prefault({}),
  integrations: z.record(z.string(), integrationSchema).default({}),
  /** The status page and the API on this machine. */
  http: z.strictObject({ port: z.number().default(7717), token: z.string().exactOptional() }).prefault({}),
  logging: z.strictObject({ level: z.string().default("info"), file: z.string().exactOptional() }).prefault({}),
  metrics: z
    .strictObject({
      enabled: z.boolean().default(false),
      endpoint: z.string().exactOptional(),
      apiKey: z.string().exactOptional(),
    })
    .prefault({}),
});

export type OwnerSettings = Omit<z.infer<typeof ownerSettingsSchema>, "budgets"> & { readonly budgets: Budgets };
