import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { audit } from "#src/engine/domain.ts";
import { mustExist as mustExistRow, redact } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { jsonRecord, numberIn, textIn } from "#test/checked-reads.ts";

describe("redact", () => {
  test("masks sensitive keys whole", () => {
    expect(
      redact({
        token: "abc",
        password: "hunter2",
        apiKey: "k",
        api_key: "k2",
        Authorization: "Bearer x",
        clientSecret: "s",
        safe: "keep",
      }),
    ).toEqual({
      token: "[REDACTED]",
      password: "[REDACTED]",
      apiKey: "[REDACTED]",
      api_key: "[REDACTED]",
      Authorization: "[REDACTED]",
      clientSecret: "[REDACTED]",
      safe: "keep",
    });
  });

  test("masks secret shapes inside ordinary strings", () => {
    expect(redact("Bearer abc.def")).toBe("[REDACTED]");
    expect(redact("key sk-abcdefghij")).toBe("key [REDACTED]");
    expect(redact("ghp_abcdefghijkl")).toBe("[REDACTED]");
    expect(redact("xoxb-1234-5678")).toBe("[REDACTED]");
  });

  test("leaves ordinary values alone", () => {
    expect(redact({ id: "01ABC", status: "done", count: 3, path: "src/a.ts", ok: true, none: null })).toEqual({
      id: "01ABC",
      status: "done",
      count: 3,
      path: "src/a.ts",
      ok: true,
      none: null,
    });
  });

  test("a numeric count under a sensitive-looking key is kept", () => {
    expect(redact({ tokensBefore: 1000, tokensAfter: 400, token: "abc" })).toEqual({
      tokensBefore: 1000,
      tokensAfter: 400,
      token: "[REDACTED]",
    });
  });

  test("walks nested arrays and objects", () => {
    expect(redact({ a: [{ token: "x", keep: 1 }, ["sk-abcdef", "plain"]] })).toEqual({
      a: [{ token: "[REDACTED]", keep: 1 }, ["[REDACTED]", "plain"]],
    });
  });
});

describe("audit redaction", () => {
  test("audit rows never store a secret", () => {
    const db = openDatabase(":memory:");
    audit(
      db,
      1,
      "tester",
      "approval.decided",
      "approval",
      "ap_1",
      { authorization: "Bearer abc", nested: { password: "p" }, list: [{ api_key: "k" }] },
      {
        status: "approved",
        count: 2,
        path: "src/a.ts",
        note: "used sk-abcdefgh",
        raw: "xoxb-9999-8888",
      },
    );
    const row = mustExistRow(
      checkedRow(
        z.object({ before_json: z.string(), after_json: z.string() }),
        db.query("SELECT before_json, after_json FROM audit_log LIMIT 1").get(),
      ),
      "row",
    );
    expect(row.before_json).not.toContain("Bearer abc");
    expect(row.before_json).not.toContain('"p"');
    expect(row.before_json).not.toContain('"k"');
    const after = jsonRecord(row.after_json);
    expect(textIn(after, "status")).toBe("approved");
    expect(numberIn(after, "count")).toBe(2);
    expect(textIn(after, "path")).toBe("src/a.ts");
    expect(textIn(after, "note")).toContain("[REDACTED]");
    expect(textIn(after, "raw")).toBe("[REDACTED]");
  });
});
