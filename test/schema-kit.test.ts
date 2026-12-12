import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { decode, defineSchema } from "#src/shared/schema.ts";

const UserSchema = z.object({ name: z.string().min(1) });
type User = z.infer<typeof UserSchema>;

describe("schema kit", () => {
  test("decode returns the value for valid input", () => {
    const result = decode(UserSchema, { name: "Ada" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const user: User = result.value;
    expect(user.name).toBe("Ada");
  });

  test("decode reports issues instead of throwing for malformed input", () => {
    const result = decode(UserSchema, { name: "" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0]?.path).toEqual(["name"]);
    expect(() => decode(UserSchema, null)).not.toThrow();
  });

  test("defineSchema carries a malformed input that must fail", () => {
    const definition = defineSchema("user", UserSchema, { name: "" });
    expect(definition.name).toBe("user");
    expect(definition.schema.safeParse(definition.malformed).success).toBe(false);
  });

  test("defineSchema refuses a malformed input that actually parses", () => {
    expect(() => defineSchema("user", UserSchema, { name: "valid" })).toThrow("accepts its own malformed input");
  });
});
