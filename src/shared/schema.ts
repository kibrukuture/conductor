import { z } from "zod";
import { ConductorError } from "#src/shared/core.ts";

export interface DecodeFailure {
  readonly ok: false;
  readonly issues: readonly z.core.$ZodIssue[];
}

export interface DecodeSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export type DecodeResult<T> = DecodeSuccess<T> | DecodeFailure;

/** Parses external input into a domain value without throwing. */
export function decode<T>(schema: z.ZodType<T>, input: unknown): DecodeResult<T> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, issues: parsed.error.issues };
}

export interface SchemaDefinition<T> {
  readonly name: string;
  readonly schema: z.ZodType<T>;
  /** An input that must not parse. Every schema carries one. */
  readonly malformed: unknown;
}

/**
 * A schema is defined together with a malformed input that it rejects. This
 * makes the negative test part of the definition instead of an afterthought.
 */
export function defineSchema<T>(name: string, schema: z.ZodType<T>, malformed: unknown): SchemaDefinition<T> {
  if (schema.safeParse(malformed).success) {
    throw new Error(`schema ${name} accepts its own malformed input`);
  }
  return { name, schema, malformed };
}

/** One database row, checked. A row of another shape is a bug and stops the read. */
export function checkedRow<S extends z.ZodType>(schema: S, input: unknown): z.output<S> | null {
  if (input === null || input === undefined) return null;
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  throw new ConductorError("internal", `database row has an unexpected shape: ${issues.join("; ")}`);
}

/** Database rows, each one checked. */
export function checkedRows<S extends z.ZodType>(schema: S, input: readonly unknown[]): z.output<S>[] {
  return input.flatMap((entry) => checkedRow(schema, entry) ?? []);
}

/** The row of a query that selects only an id. */
export const idRowSchema = z.object({ id: z.string() });
export type IdRow = z.infer<typeof idRowSchema>;

/** The row of a query that counts as `n`. */
export const countRowSchema = z.object({ n: z.number() });
export type CountRow = z.infer<typeof countRowSchema>;
