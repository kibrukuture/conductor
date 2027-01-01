import { z } from "zod";

/**
 * A proof says what the code has to do, as data: which function is asked, what it
 * is given, and what has to come. Nobody writes down whether that is so. It is
 * found out by asking, each time, so there is nothing that could be out of date.
 */
const caseSchema = z
  .strictObject({ gives: z.array(z.unknown()), wants: z.unknown() })
  .refine((one) => "wants" in one, "a case says what it wants");

const proofSchema = z.strictObject({
  /** What works once it holds. One line: a report is no proof. */
  says: z
    .string()
    .min(8)
    .max(80)
    .regex(/^[^\n\r]+$/),
  asks: z.string().regex(/^[\w./@-]+\.tsx?#[\w$]+$/),
  cases: z.array(caseSchema).min(1),
  /** A program it can't be asked without. */
  needs: z
    .string()
    .regex(/^[\w.-]+$/)
    .exactOptional(),
});

export type ProofCase = z.infer<typeof caseSchema>;
export type Proof = z.infer<typeof proofSchema>;

export const PROOFS_FOLDER = "proofs/";
export const WAYS_FOLDER = "proofs/ways/";
export const SEAL_FILE = "proofs/seal.pub";
const PROOF_PATH = /^proofs\/([\w-]+)\.json$/;
const COMPANION_PATH = /^proofs\/(?:[\w-]+\.sealed|seal\.pub|ways\/[\w-]+\.tsx?)$/;

/** The name of a proof by its file, or null when the file is none. */
export function proofNameOf(path: string): string | null {
  return PROOF_PATH.exec(path)?.[1] ?? null;
}

export function proofPathOf(name: string): string {
  return `${PROOFS_FOLDER}${name}.json`;
}

export function sealedPathOf(name: string): string {
  return `${PROOFS_FOLDER}${name}.sealed`;
}

/** A file in the folder of proofs that nobody would ever ask looks like a proof and is none. */
export function isLostProof(path: string): boolean {
  return path.startsWith(PROOFS_FOLDER) && proofNameOf(path) === null && !COMPANION_PATH.test(path);
}

export function readProof(written: unknown): Proof | null {
  const proof = proofSchema.safeParse(written);
  return proof.success ? proof.data : null;
}

export function askedFileOf({ asks }: Proof): { readonly file: string; readonly name: string } {
  const [file = "", name = ""] = asks.split("#");
  return { file, name };
}

/** What the function answers when it throws. */
export const THROWN = { throws: true } as const;

/** Whether two values are the same as data, whatever they were made of. */
export function isSame(one: unknown, other: unknown): boolean {
  return Bun.deepEquals(one, other, true);
}
