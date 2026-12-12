import { z } from "zod";
import { ConductorError, parseJson } from "#src/shared/core.ts";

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

/** Arbitrary JSON, expressed without z.any() or z.unknown(). */
export const jsonShape: z.ZodType<unknown> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(jsonShape), z.record(z.string(), jsonShape)]),
);

export type JsonShape = z.infer<typeof jsonShape>;

/** The row of a query that selects only an id. */
export const idRowSchema = z.object({ id: z.string() });
export type IdRow = z.infer<typeof idRowSchema>;

/** The row of a query that counts as `n`. */
export const countRowSchema = z.object({ n: z.number() });
export type CountRow = z.infer<typeof countRowSchema>;

/** Stored JSON that decides something. Absent is the fallback; malformed stops the read. */
export function checkedJson<S extends z.ZodType>(
  schema: S,
  text: string | null | undefined,
  fallback: z.output<S>,
): z.output<S> {
  if (text === null || text === undefined) return fallback;
  const parsed = schema.safeParse(parseJson(text));
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  throw new ConductorError("internal", `stored JSON has an unexpected shape: ${issues.join("; ")}`);
}

/** Stored JSON that is only shown. Anything unreadable is the fallback. */
export function jsonOr<S extends z.ZodType>(
  schema: S,
  text: string | null | undefined,
  fallback: z.output<S>,
): z.output<S> {
  return jsonOrNull(schema, text) ?? fallback;
}

/** Stored JSON that is only shown, or null when it is absent or unreadable. */
export function jsonOrNull<S extends z.ZodType>(schema: S, text: string | null | undefined): z.output<S> | null {
  const parsed = schema.safeParse(parseJson(text));
  return parsed.success ? parsed.data : null;
}

/** A stored list of names, keys or paths. */
export const textListSchema = z.array(z.string());
export type TextList = z.infer<typeof textListSchema>;
