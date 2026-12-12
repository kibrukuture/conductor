import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureProjectRepository } from "#src/capabilities/truth/index.ts";
import { assertNotOwnSource } from "#src/shared/state-dir.ts";
import { messageOf, rejectionOf } from "#test/checked-reads.ts";

const OWN_ROOT = join(import.meta.dir, "..");

describe("Conductor never rewrites the copy that is running", () => {
  test("its own folder is refused as a project, with the way to do it", async () => {
    expect(messageOf(await rejectionOf(ensureProjectRepository(OWN_ROOT)))).toContain("use the installed `conduct`");
  });

  test("another name for the same folder, or a folder around it, is refused too", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-own-"));
    try {
      symlinkSync(OWN_ROOT, join(dir, "link"));
      expect(() => assertNotOwnSource(join(dir, "link"))).toThrow("running now");
      expect(() => assertNotOwnSource(join(OWN_ROOT, ".."))).toThrow("running now");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("another copy of Conductor is a project like any other", () => {
    expect(() => assertNotOwnSource(OWN_ROOT, "/somewhere/else/conductor")).not.toThrow();
  });
});
