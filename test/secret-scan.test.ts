import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanSecrets } from "#src/capabilities/truth/index.ts";

const root = mkdtempSync(join(tmpdir(), "conductor-secrets-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a file nobody can read is kept out like a secret; a folder and a missing file are not", () => {
  writeFileSync(join(root, "plain.txt"), "hello\n");
  writeFileSync(join(root, "closed.txt"), "hello\n");
  chmodSync(join(root, "closed.txt"), 0o000);
  mkdirSync(join(root, "folder"));
  expect(scanSecrets(root, ["plain.txt", "closed.txt", "folder", "gone.txt"])).toEqual([
    { path: "closed.txt", rule: "unreadable-file" },
  ]);
});

test("a configured secret is found in an ordinary file", () => {
  writeFileSync(join(root, "settings.txt"), "value = not-a-real-secret-1\n");
  expect(scanSecrets(root, ["settings.txt"], ["not-a-real-secret-1"])).toEqual([
    { path: "settings.txt", rule: "configured-secret" },
  ]);
});
