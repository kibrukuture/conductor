import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureEvidence } from "#src/capabilities/truth/index.ts";
import { readEvidenceManifest } from "#test/evidence-reads.ts";

const NOW = 1_700_000_000_000;

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "conductor-evidence-"));
}

function sha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

describe("evidence bundles", () => {
  test("records commands, output hashes, tools, environment and artifacts", async () => {
    const root = workspace();
    const artifact = join(root, "shot.png");
    writeFileSync(artifact, Buffer.from("not really a png"));
    process.env["MY_SECRET"] = "super-secret";
    try {
      const bundle = await captureEvidence({
        outputRoot: root,
        stepId: "step / one",
        runId: "run 1",
        now: NOW,
        environmentKeys: ["MY_SECRET", "CONDUCTOR_KILL"],
        artifacts: [artifact],
        commands: [{ command: "printf hello" }, { command: "sh -c 'echo oops >&2; exit 3'" }],
        cwd: root,
      });

      expect(bundle.directory).toBe(join(root, "step-one", "run-1"));
      expect(bundle.manifest.generatedAt).toBe(new Date(NOW).toISOString());
      expect(bundle.manifest.stepId).toBe("step / one");
      expect(bundle.manifest.runId).toBe("run 1");
      expect(bundle.manifest.commands).toHaveLength(2);

      const [ok, failed] = bundle.manifest.commands;
      expect(ok?.exitCode).toBe(0);
      expect(ok?.hasTimedOut).toBe(false);
      expect(readFileSync(ok?.stdout.path ?? "", "utf8")).toBe("hello");
      expect(ok?.stdout.sha256).toBe(sha256(new TextEncoder().encode("hello")));
      expect(ok?.stdout.bytes).toBe(5);
      expect(failed?.exitCode).toBe(3);
      expect(readFileSync(failed?.stderr.path ?? "", "utf8")).toBe("oops\n");
      expect(failed?.stderr.sha256).toBe(sha256(new TextEncoder().encode("oops\n")));
      expect(ok?.metaPath.endsWith("acceptance-01.meta.json")).toBe(true);

      expect(bundle.manifest.tools["bun"]).toBeTruthy();
      expect(bundle.manifest.tools["git"]).toBeTruthy();
      expect(bundle.manifest.environment["MY_SECRET"]).toBe("[REDACTED]");

      expect(bundle.manifest.artifacts).toHaveLength(1);
      expect(bundle.manifest.artifacts[0]?.path).toBe(artifact);
      expect(bundle.manifest.artifacts[0]?.sha256).toBe(sha256(readFileSync(artifact)));
      expect(bundle.manifest.artifacts[0]?.bytes).toBe(16);

      const serialized = readFileSync(bundle.manifestPath);
      expect(bundle.manifestHash).toBe(sha256(serialized));
      expect(readEvidenceManifest(bundle.manifestPath).commands).toHaveLength(2);
    } finally {
      process.env["MY_SECRET"] = "";
    }
  }, 30_000);

  test("a timed out command is recorded, not thrown", async () => {
    const root = workspace();
    const bundle = await captureEvidence({
      outputRoot: root,
      commands: [{ command: "sleep 5", timeoutMs: 50 }],
      environmentKeys: [],
      cwd: root,
    });
    const command = bundle.manifest.commands[0];
    expect(command?.hasTimedOut).toBe(true);
    expect(command?.exitCode).toBeNull();
    expect(command?.durationMs).toBeGreaterThanOrEqual(40);
  }, 30_000);

  test("a missing artifact is an input error", async () => {
    const root = workspace();
    const failure = await captureEvidence({
      outputRoot: root,
      commands: [],
      artifacts: [join(root, "absent.png")],
      environmentKeys: [],
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error ? failure.message : "").toContain("artifact not found");
  });

  test("step and run names cannot escape the output root", async () => {
    const root = workspace();
    const bundle = await captureEvidence({
      outputRoot: join(root, "evidence"),
      stepId: "../../etc",
      runId: "../passwd",
      commands: [{ command: "true" }],
      environmentKeys: [],
    });
    expect(bundle.manifestPath.startsWith(join(root, "evidence"))).toBe(true);
    expect(bundle.manifestPath).toContain("etc");
    expect(bundle.manifestPath).toContain("passwd");
    expect(bundle.manifestPath).not.toContain("..");
  });

  test("a malformed manifest is rejected by the reader", () => {
    const root = workspace();
    const path = join(root, "manifest.json");
    writeFileSync(path, "{}");
    expect(() => readEvidenceManifest(path)).toThrow("not an evidence manifest");
  });
});
