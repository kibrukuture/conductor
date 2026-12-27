import { z } from "zod";

// A branded id can only come from the schema that checked its text; the brand
// itself does not exist while the program runs.
const ulidSchema = z
  .string()
  .regex(/^[0-9A-HJKMNP-TV-Z]{26}$/i)
  .brand<"Ulid">();

export type Ulid = z.infer<typeof ulidSchema>;

export function assertUlid(text: string): Ulid {
  const parsed = ulidSchema.safeParse(text);
  if (!parsed.success) throw new TypeError(`not a ULID: ${text}`);
  return parsed.data;
}
