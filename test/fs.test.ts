import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInside } from "#src/shared/fs.ts";

describe("workspace path resolution", () => {
  test("accepts a path inside the root and refuses an escape", () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-fs-"));
    expect(resolveInside(root, "notes/a.md")).toBe(realpathSync(root) + "/notes/a.md");
    expect(() => resolveInside(root, "../outside.md")).toThrow("escapes");
  });

  test("follows a symlinked directory and refuses one that leaves the root", () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-fs-root-"));
    const outside = mkdtempSync(join(tmpdir(), "conductor-fs-outside-"));
    writeFileSync(join(outside, "secret.md"), "secret");
    symlinkSync(outside, join(root, "leave"));
    mkdirSync(join(root, "inside"));
    symlinkSync(join(root, "inside"), join(root, "stay"));

    expect(() => resolveInside(root, "leave/secret.md")).toThrow("escapes");
    expect(resolveInside(root, "stay/new.md")).toBe(realpathSync(join(root, "inside")) + "/new.md");
  });

  test("a broken symlink is refused instead of resolved textually", () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-fs-broken-"));
    symlinkSync(join(root, "missing-target"), join(root, "broken"));
    expect(() => resolveInside(root, "broken/new.md")).toThrow("escapes");
  });
});
