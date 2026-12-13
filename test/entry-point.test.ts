import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findMissingEntry } from "#src/capabilities/enforcement/index.ts";
import { CLEAN_SOURCE, fixtureRepo, git } from "#test/enforcement-fixtures.ts";

const isMissing = (packageFields: Readonly<Record<string, unknown>>, files: Record<string, string> = {}): boolean => {
  const own = { "src/main.ts": CLEAN_SOURCE, "test/main.test.ts": "", ...files };
  const root = fixtureRepo({ "package.json": JSON.stringify(packageFields), ...own });
  return findMissingEntry(root, "HEAD", null) !== null;
};

test("a program, a tool, a library and a page each have their way in", () => {
  expect(isMissing({ scripts: { start: "PORT=3000 bun --hot src/main.ts" } })).toBe(false);
  expect(isMissing({ bin: { tool: "./src/main.ts" } })).toBe(false);
  expect(isMissing({ exports: { ".": { import: "./src/main.ts" } } })).toBe(false);
  expect(isMissing({ exports: { "./*": "./src/*.ts" } })).toBe(false);
  expect(isMissing({ scripts: { dev: "bunx next dev" }, dependencies: { next: "16" } })).toBe(false);
  expect(isMissing({}, { "index.html": "<p></p>" })).toBe(false);
  expect(isMissing({}, { "apps/web/package.json": '{"main":"./a.ts"}', "apps/web/a.ts": CLEAN_SOURCE })).toBe(false);
});

test("an entry in name only does not count", () => {
  expect(isMissing({})).toBe(true);
  expect(isMissing({ scripts: { start: "true" } })).toBe(true);
  expect(isMissing({ scripts: { start: "bun src/gone.ts" } })).toBe(true);
  expect(isMissing({ scripts: { start: "bun test test/main.test.ts" } })).toBe(true);
  expect(isMissing({ scripts: { start: "echo zod" }, dependencies: { zod: "4" } })).toBe(true);
  expect(isMissing({ exports: "./dist/main.js" })).toBe(true);
});

test("a project that had code and no way in before is not held to it; a new one is", () => {
  const root = fixtureRepo({ "package.json": "{}" });
  const start = git(root, ["rev-parse", "HEAD"]);
  const add = (file: string): string => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, file), CLEAN_SOURCE);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-qm", file]);
    return git(root, ["rev-parse", "HEAD"]);
  };
  const first = add("src/a.ts");
  const second = add("src/b.ts");
  expect(findMissingEntry(root, first, start)?.ruleId).toBe("CTS-NO-ENTRY");
  expect(findMissingEntry(root, second, first)).toBeNull();
});
