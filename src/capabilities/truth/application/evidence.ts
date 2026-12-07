import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  EvidenceArtifact,
  EvidenceBundle,
  EvidenceCommandResult,
  EvidenceManifest,
  EvidenceOptions,
  EvidenceStream,
} from "#src/capabilities/truth/domain/evidence.ts";
import { ConductorError, redact } from "#src/shared/core.ts";

const SECRET_KEY = /(token|secret|password|passwd|api[_-]?key|authorization|credential)/i;
const DEFAULT_ENV = ["CI", "NODE_ENV", "CONDUCTOR_KILL"];

function safeName(text: string): string {
  const name = text
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return name || "unnamed";
}

function sha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

async function runCapture(
  command: string,
  args: readonly string[],
  cwd: string,
): Promise<{ exitCode: number | null; stdout: Uint8Array; stderr: Uint8Array }> {
  const child = Bun.spawn([command, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
    child.exited,
  ]);
  return { exitCode, stdout: new Uint8Array(stdout), stderr: new Uint8Array(stderr) };
}

function toolVersions(cwd: string): Promise<Record<string, string | null>> {
  const tools: [string, string, string[]][] = [
    ["bun", "bun", ["--version"]],
    ["git", "git", ["--version"]],
    ["tsc", join(cwd, "node_modules", ".bin", "tsc"), ["--version"]],
    ["eslint", join(cwd, "tools/typecheck/node_modules/eslint/bin/eslint.js"), ["--version"]],
  ];
  return Promise.all(
    tools.map(async ([name, command, args]) => {
      try {
        const output = await runCapture(command, args, cwd);
        const text = new TextDecoder().decode(output.stdout).trim();
        return [name, output.exitCode === 0 && text ? text : null] as const;
      } catch {
        return [name, null] as const;
      }
    }),
  ).then((entries) => Object.fromEntries(entries));
}

function envSnapshot(keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const text = process.env[key];
    if (text === undefined) continue;
    out[key] = SECRET_KEY.test(key) ? "[REDACTED]" : String(redact(text));
  }
  return out;
}

function artifactOf(path: string): EvidenceArtifact {
  if (!existsSync(path)) throw new ConductorError("not_found", `artifact not found: ${path}`);
  const bytes = readFileSync(path);
  return { path, bytes: statSync(path).size, sha256: sha256(bytes) };
}

function streamOf(path: string, bytes: Uint8Array, maxBytes: number): EvidenceStream {
  const stored = bytes.byteLength > maxBytes ? bytes.slice(0, maxBytes) : bytes;
  writeFileSync(path, stored);
  return {
    path,
    bytes: stored.byteLength,
    sha256: sha256(stored),
    truncated: bytes.byteLength > maxBytes,
  };
}

async function runCommand(
  spec: EvidenceOptions["commands"][number],
  index: number,
  dir: string,
  defaultCwd: string,
  maxOutputBytes: number,
): Promise<EvidenceCommandResult> {
  const cwd = spec.cwd ?? defaultCwd;
  const timeoutMs = spec.timeoutMs ?? 120_000;
  const started = performance.now();
  const child = Bun.spawn(["/bin/sh", "-c", spec.command], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: process.env,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
    child.exited,
  ]).finally(() => clearTimeout(timer));
  const durationMs = Math.round(performance.now() - started);
  const stem = `acceptance-${String(index + 1).padStart(2, "0")}`;
  const stdoutStream = streamOf(join(dir, `${stem}.stdout`), new Uint8Array(stdout), maxOutputBytes);
  const stderrStream = streamOf(join(dir, `${stem}.stderr`), new Uint8Array(stderr), maxOutputBytes);
  const metaPath = join(dir, `${stem}.meta.json`);
  writeFileSync(
    metaPath,
    `${JSON.stringify(
      {
        command: spec.command,
        cwd,
        exitCode: timedOut ? null : exitCode,
        timedOut,
        durationMs,
        stdout: { sha256: stdoutStream.sha256, bytes: stdoutStream.bytes, truncated: stdoutStream.truncated },
        stderr: { sha256: stderrStream.sha256, bytes: stderrStream.bytes, truncated: stderrStream.truncated },
      },
      null,
      2,
    )}\n`,
  );
  return {
    command: spec.command,
    cwd,
    exitCode: timedOut ? null : exitCode,
    timedOut,
    durationMs,
    stdout: stdoutStream,
    stderr: stderrStream,
    metaPath,
  };
}

/**
 * Runs the acceptance commands and records everything a later reader needs to
 * re-check the claim. A non-zero exit is recorded, not thrown; a missing
 * artifact is an input error.
 */
export async function captureEvidence(options: EvidenceOptions): Promise<EvidenceBundle> {
  const cwd = options.cwd ?? process.cwd();
  const dir = join(options.outputRoot, safeName(options.stepId ?? "step"), safeName(options.runId ?? "run"));
  mkdirSync(dir, { recursive: true });
  mkdirSync(dirname(dir), { recursive: true });

  const commands: EvidenceCommandResult[] = [];
  for (const [index, spec] of options.commands.entries()) {
    commands.push(await runCommand(spec, index, dir, cwd, options.maxOutputBytes ?? 1_000_000));
  }
  const artifacts = (options.artifacts ?? []).map(artifactOf);
  const commit = await (async () => {
    try {
      const output = await runCapture("git", ["-C", cwd, "rev-parse", "HEAD"], cwd);
      const text = new TextDecoder().decode(output.stdout).trim();
      return output.exitCode === 0 ? text : null;
    } catch {
      return null;
    }
  })();
  const manifest: EvidenceManifest = {
    version: 1,
    generatedAt: new Date(options.now ?? Date.now()).toISOString(),
    stepId: options.stepId ?? null,
    runId: options.runId ?? null,
    commit,
    tools: await toolVersions(cwd),
    environment: envSnapshot(options.environmentKeys ?? DEFAULT_ENV),
    commands,
    artifacts,
  };
  const manifestPath = join(dir, "manifest.json");
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(manifestPath, json);
  const manifestHash = sha256(new TextEncoder().encode(json));
  return { directory: dir, manifestPath, manifestHash, manifest };
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

function isEvidenceManifest(input: unknown): input is EvidenceManifest {
  if (!isRecord(input)) return false;
  return (
    input["version"] === 1 &&
    typeof input["generatedAt"] === "string" &&
    Array.isArray(input["commands"]) &&
    Array.isArray(input["artifacts"]) &&
    isRecord(input["tools"]) &&
    isRecord(input["environment"])
  );
}

export function readEvidenceManifest(path: string): EvidenceManifest {
  const parsed: unknown = JSON.parse(readFileSync(path).toString("utf8"));
  if (!isEvidenceManifest(parsed)) {
    throw new ConductorError("invalid_input", `not an evidence manifest: ${path}`);
  }
  return parsed;
}
