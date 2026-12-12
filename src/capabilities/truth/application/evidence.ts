import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  EvidenceArtifact,
  EvidenceBundle,
  EvidenceCommandResult,
  EvidenceManifest,
  EvidenceOptions,
  EvidenceStream,
  EvidenceTerminal,
} from "#src/capabilities/truth/domain/evidence.ts";
import { evidenceManifestSchema } from "#src/capabilities/truth/domain/evidence.ts";
import { recordTerminal, replayCast } from "#src/capabilities/visual/index.ts";
import { openShellCommand, shellLineOf } from "#src/runtime/program/project-command.ts";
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
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
  ]);
  const exitCode = await child.exited;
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
  const projectCommand = openShellCommand(spec.command, cwd);
  const child = Bun.spawn(projectCommand.args, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: projectCommand.env,
  });
  let hasTimedOut = false;
  const timer = setTimeout(() => {
    hasTimedOut = true;
    child.kill();
  }, timeoutMs);
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
  ]);
  const exitCode = await child.exited;
  clearTimeout(timer);
  projectCommand.close();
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
        exitCode: hasTimedOut ? null : exitCode,
        hasTimedOut,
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
    exitCode: hasTimedOut ? null : exitCode,
    hasTimedOut,
    durationMs,
    stdout: stdoutStream,
    stderr: stderrStream,
    metaPath,
  };
}

/** One terminal type and one clock, so a recording can be made again. */
const TERMINAL_ENV = { TERM: "xterm-256color", SHELL: "/bin/sh", TZ: "UTC", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" };

async function runRecordedCommand(
  spec: EvidenceOptions["commands"][number],
  index: number,
  dir: string,
  cwd: string,
  maxOutputBytes: number,
): Promise<{ commandResult: EvidenceCommandResult; terminal: EvidenceTerminal }> {
  const stem = `acceptance-${String(index + 1).padStart(2, "0")}`;
  // The recorder is Conductor's; only the command it records is the project's.
  const projectCommand = openShellCommand(spec.command, cwd, TERMINAL_ENV);
  const capture = await recordTerminal({
    command: shellLineOf(projectCommand),
    title: spec.command,
    cwd,
    outputDir: join(dir, `${stem}-terminal`),
    timeoutMs: spec.timeoutMs ?? 120_000,
  }).finally(() => projectCommand.close());
  const replayText = replayCast(capture.castPath).output;
  const stdoutStream = streamOf(join(dir, `${stem}.stdout`), new TextEncoder().encode(replayText), maxOutputBytes);
  const stderrStream = streamOf(join(dir, `${stem}.stderr`), new Uint8Array(), maxOutputBytes);
  const metaPath = join(dir, `${stem}.meta.json`);
  writeFileSync(
    metaPath,
    `${JSON.stringify(
      {
        command: spec.command,
        cwd,
        exitCode: capture.exitCode,
        hasTimedOut: false,
        durationMs: capture.commandDurationMs,
        recorded: true,
        cast: { sha256: capture.castSha256, path: capture.castPath },
        video: { sha256: capture.videoSha256, path: capture.videoPath },
      },
      null,
      2,
    )}\n`,
  );
  return {
    commandResult: {
      command: spec.command,
      cwd,
      exitCode: capture.exitCode,
      hasTimedOut: false,
      durationMs: capture.commandDurationMs,
      stdout: stdoutStream,
      stderr: stderrStream,
      metaPath,
    },
    terminal: {
      command: spec.command,
      durationMs: capture.commandDurationMs,
      events: capture.events,
      exitCode: capture.exitCode,
      cast: artifactOf(capture.castPath),
      gif: artifactOf(capture.gifPath),
      video: artifactOf(capture.videoPath),
    },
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

  const maxOutputBytes = options.maxOutputBytes ?? 1_000_000;
  const commands: EvidenceCommandResult[] = [];
  const sessions: EvidenceTerminal[] = [];
  for (const [index, spec] of options.commands.entries()) {
    if (spec.record) {
      const recorded = await runRecordedCommand(spec, index, dir, spec.cwd ?? cwd, maxOutputBytes);
      commands.push(recorded.commandResult);
      sessions.push(recorded.terminal);
    } else {
      commands.push(await runCommand(spec, index, dir, cwd, maxOutputBytes));
    }
  }
  const recordedPaths = sessions.flatMap((entry) => [entry.cast.path, entry.gif.path, entry.video.path]);
  const artifacts = [...(options.artifacts ?? []), ...recordedPaths].map(artifactOf);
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
    ...(sessions.length > 0 ? { terminal: sessions } : {}),
  };
  const manifestPath = join(dir, "manifest.json");
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(manifestPath, json);
  const manifestHash = sha256(new TextEncoder().encode(json));
  return { directory: dir, manifestPath, manifestHash, manifest };
}

export function readEvidenceManifest(path: string): EvidenceManifest {
  const parsed = evidenceManifestSchema.safeParse(JSON.parse(readFileSync(path).toString("utf8")));
  if (!parsed.success) throw new ConductorError("invalid_input", `not an evidence manifest: ${path}`);
  return parsed.data;
}
