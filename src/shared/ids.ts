import { z } from "zod";

// Branded ids make the string-typed identifiers distinguishable at compile
// time. They have no runtime representation; a brand is only given by the
// schema that checked the text.
const ULID_TEXT = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ulidText = z.string().regex(ULID_TEXT);
const ulidSchema = ulidText.brand<"Ulid">();
const workspaceIdSchema = ulidText.brand<"WorkspaceId">();
const sessionIdSchema = ulidText.brand<"SessionId">();
const planIdSchema = ulidText.brand<"PlanId">();
const stepIdSchema = ulidText.brand<"StepId">();
const runIdSchema = ulidText.brand<"RunId">();
const approvalIdSchema = ulidText.brand<"ApprovalId">();

export type Ulid = z.infer<typeof ulidSchema>;
export type WorkspaceId = z.infer<typeof workspaceIdSchema>;
export type SessionId = z.infer<typeof sessionIdSchema>;
export type PlanId = z.infer<typeof planIdSchema>;
export type StepId = z.infer<typeof stepIdSchema>;
export type RunId = z.infer<typeof runIdSchema>;
export type ApprovalId = z.infer<typeof approvalIdSchema>;

function assertId<S extends z.ZodType>(schema: S, text: string, label: string): z.output<S> {
  const parsed = schema.safeParse(text);
  if (!parsed.success) throw new TypeError(`not a ${label}: ${text}`);
  return parsed.data;
}

export function isUuid(text: string): boolean {
  return UUID_TEXT.test(text);
}

export function assertUlid(text: string): Ulid {
  return assertId(ulidSchema, text, "ULID");
}
