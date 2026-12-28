import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanSecrets } from "#src/capabilities/enforcement/index.ts";
import { withoutSecrets } from "#src/shared/secret-shapes.ts";

const root = mkdtempSync(join(tmpdir(), "conductor-secrets-"));
/** Made up, and put together here so that no real scanner takes this file for a leak. */
const LETTERS = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0";
const made = (...parts: string[]) => parts.join("");

const MADE_UP: Readonly<Record<string, string>> = {
  "model-key old": made("sk-", LETTERS),
  "model-key project": made("sk-", "proj-", LETTERS),
  "model-key api": made("sk-", "ant-api03-", LETTERS),
  "model-key router": made("sk-", "or-v1-", LETTERS),
  "payment-key": made("sk", "_live_", LETTERS),
  "address-with-password": made("postgres://me:", LETTERS, "@db.example.com/x"),
  "private-key plain": made("-----BEGIN ", "PRIVATE KEY-----"),
  "private-key locked": made("-----BEGIN ", "ENCRYPTED PRIVATE KEY-----"),
  "google-client-secret": made("GOC", "SPX-", LETTERS.slice(0, 28)),
  "npm-token": made("npm", "_", LETTERS.slice(0, 36)),
  "aws-access-key": made("AS", "IA", "ABCDEFGHIJKLMNOP"),
  "github-token": made("gh", "p_", LETTERS),
  "slack-token": made("xo", "xb-", "1234567890-abcdef"),
  "signed-token": made("ey", "J", LETTERS, ".ey", "J", LETTERS, ".", LETTERS),
};

function scan(name: string, body: string | Uint8Array): string[] {
  writeFileSync(join(root, name), body);
  return scanSecrets(root, [name]).map((finding) => `${finding.line} ${finding.message.split(": ").at(-1)}`);
}

describe("a key never gets into the code", () => {
  for (const [name, secret] of Object.entries(MADE_UP)) {
    test(`${name} is found by its kind and line, and never repeated`, () => {
      const [rule = ""] = name.split(" ");
      expect(scan("settings.ts", `// one\nconst key = "${secret}";\n`)).toEqual([`2 ${rule}`]);
      expect(JSON.stringify(scanSecrets(root, ["settings.ts"]))).not.toContain(secret);
      expect(withoutSecrets(`before ${secret} after`)).not.toContain(secret);
    });
  }

  test("a very large file and a binary one are searched too", () => {
    const secret = MADE_UP["npm-token"] ?? "";
    expect(scan("large.txt", `${"x".repeat(99)}\n`.repeat(170_000) + secret)).toEqual(["170001 npm-token"]);
    // Right where one piece of the file ends and the next begins.
    const edge = 8 * 1024 * 1024 - 10;
    expect(scan("edge.txt", `${" ".repeat(edge)}${secret} `)).toEqual(["1 npm-token"]);
    expect(
      scan("store.db", Buffer.concat([Buffer.from([0, 255, 0, 200]), Buffer.from(secret), Buffer.from([0])])),
    ).toEqual(["1 npm-token"]);
  });

  test("examples and ordinary code are left alone", () => {
    const fine = [
      "postgres://user:password@localhost:5432/app",
      "postgres://user:${PASSWORD}@db.example.com/x",
      "const key = 'sk-...';",
      "https://example.com:8080/path@2x.png",
      "task-list-with-a-rather-long-name-in-kebab-case-here",
      "sha256-A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0A1b=",
    ];
    expect(scan("fine.txt", fine.join("\n"))).toEqual([]);
  });

  test("a file made to hold keys is refused by its name, and its example is not", () => {
    for (const name of [".env", "service-account.json"]) expect(scan(name, "A=1\n")).toHaveLength(1);
    expect(scan(".env.example", "A=1\n")).toEqual([]);
  });

  test("a file nobody can read is not taken for a clean one", () => {
    writeFileSync(join(root, "closed.txt"), "hello\n");
    chmodSync(join(root, "closed.txt"), 0o000);
    expect(scanSecrets(root, ["closed.txt"])).toHaveLength(1);
  });
});
