import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintAcceptance } from "#src/agent/acceptance.ts";
import { acceptanceToCommand, runAcceptance } from "#src/agent/verify.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { resolveInside } from "#src/shared/fs.ts";
import { rejectionOf } from "#test/checked-reads.ts";

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "conductor-artifact-"));
}

describe("artifact criterion", () => {
  test("a screenshot passes", async () => {
    const root = workspace();
    writeFileSync(join(root, "shot.png"), Buffer.alloc(4096, 7));
    const result = await runAcceptance(
      [{ kind: "artifact", path: "shot.png", mediaType: "image/png", minBytes: 1024 }],
      {
        workspaceRoot: root,
      },
    );
    expect(result.hasPassed).toBe(true);
    expect(mustExist(result.results[0], "result.results[0]").detail).toContain("sha256");
  });

  test("a missing artifact fails", async () => {
    const root = workspace();
    const result = await runAcceptance([{ kind: "artifact", path: "nope.png", mediaType: "image/png" }], {
      workspaceRoot: root,
    });
    expect(result.hasPassed).toBe(false);
    expect(mustExist(result.results[0], "result.results[0]").detail).toContain("does not exist");
  });

  test("a tiny artifact fails the minimum size", async () => {
    const root = workspace();
    writeFileSync(join(root, "tiny.png"), Buffer.alloc(10, 1));
    const result = await runAcceptance([{ kind: "artifact", path: "tiny.png", minBytes: 1024 }], {
      workspaceRoot: root,
    });
    expect(result.hasPassed).toBe(false);
    expect(mustExist(result.results[0], "result.results[0]").detail).toContain("below the 1024 byte minimum");
  });

  test("mustChange fails on an identical file and passes on a changed one", async () => {
    const root = workspace();
    // Stored artifacts use the resolved path, exactly what runArtifact checks.
    const path = resolveInside(root, "shot.png");
    writeFileSync(path, Buffer.alloc(2048, 3));
    const digest = new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
    const db = openDatabase(":memory:");
    db.query(
      `INSERT INTO artifacts (id, run_id, kind, path, bytes, sha256, created_at, updated_at)
       VALUES ('a1', NULL, 'screenshot', ?, 2048, ?, 0, 0)`,
    ).run(path, digest);

    const identical = await runAcceptance([{ kind: "artifact", path: "shot.png", mustChange: true }], {
      workspaceRoot: root,
      db,
    });
    expect(identical.hasPassed).toBe(false);
    expect(mustExist(identical.results[0], "identical.results[0]").detail).toContain("did not change");

    writeFileSync(path, Buffer.alloc(2048, 4));
    const changed = await runAcceptance([{ kind: "artifact", path: "shot.png", mustChange: true }], {
      workspaceRoot: root,
      db,
    });
    expect(changed.hasPassed).toBe(true);
  });

  test("a path outside the root is rejected", async () => {
    const root = workspace();
    const failure = await rejectionOf(
      runAcceptance([{ kind: "artifact", path: "../escape.png" }], { workspaceRoot: root }),
    );
    expect(failure).toBeInstanceOf(ConductorError);
  });

  test("the shell form checks existence and size", () => {
    const { command } = acceptanceToCommand([
      { kind: "artifact", path: "out/demo.webm", minBytes: 2048 },
      { kind: "artifact", path: "out/shot.png", minBytes: 1024 },
    ]);
    expect(command).toContain("test -s");
    expect(command).toContain("wc -c");
    expect(command).toContain("2048");
    expect(command).toContain("out/shot.png");
  });

  test("the linter calls an artifact without mediaType or minBytes weak", () => {
    const weak = lintAcceptance([{ kind: "artifact", path: "shot.png" }]);
    expect(weak.findings.map((f) => f.code)).toContain("weak_artifact");
    const strong = lintAcceptance([{ kind: "artifact", path: "shot.png", mediaType: "image/png", minBytes: 1024 }]);
    expect(strong.level).toBe("ok");
  });
});
