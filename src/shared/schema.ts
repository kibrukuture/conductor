import type { z } from "zod";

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
