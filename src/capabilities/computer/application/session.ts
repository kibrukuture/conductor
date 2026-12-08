import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { embedded, SandboxCreateOptions } from "@trycua/cua";
import { ConductorError } from "#src/shared/core.ts";

/**
 * A bounded Linux desktop in a local sandbox. It exposes only the SDK
 * surfaces the engine needs; it is not a second planner, and it never sees the
 * host display, host credentials, host clipboard or host filesystem.
 */

export interface ComputerSessionOptions {
  readonly outputDir: string;
  /** Canonical image; defaults to the Cua Linux image. */
  readonly image?: string;
  readonly timeoutMs?: number;
}

export interface ComputerCommand {
  readonly command: string;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ComputerScreenshot {
  readonly path: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ComputerSession {
  readonly image: string;
  run(command: string, timeoutMs?: number): Promise<ComputerCommand>;
  screenshot(name: string): Promise<ComputerScreenshot>;
  click(x: number, y: number): Promise<void>;
  type(text: string): Promise<void>;
  stop(): Promise<void>;
}

const DEFAULT_IMAGE = "ghcr.io/trycua/linux:24.04";

/**
 * The host runs local sandboxes through a container engine. A host without a
 * reachable engine skips with this reason; it is never a silent pass.
 */
export function sandboxSkipReason(): string | null {
  if (process.env["CONDUCTOR_SKIP_SANDBOX_TESTS"] === "1") {
    return "the CUA sandbox surface is disabled by CONDUCTOR_SKIP_SANDBOX_TESTS";
  }
  const dockerPath = Bun.which("docker");
  if (!dockerPath) return "no container engine: docker is not on PATH";
  const engineCheck = Bun.spawnSync([dockerPath, "info", "--format", "{{.ServerVersion}}"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (engineCheck.exitCode !== 0) {
    return "the docker daemon is not reachable; start Docker Desktop or another local engine";
  }
  return null;
}

export async function startComputerSession(options: ComputerSessionOptions): Promise<ComputerSession> {
  const reason = sandboxSkipReason();
  if (reason) throw new ConductorError("internal", `a computer sandbox cannot start here: ${reason}`);
  const outputDir = resolve(options.outputDir);
  mkdirSync(outputDir, { recursive: true });
  const image = options.image ?? DEFAULT_IMAGE;
  const timeoutMs = options.timeoutMs ?? 600_000;

  const sandboxHandle = await embedded()
    .sandboxes()
    .create(
      SandboxCreateOptions.create({
        image,
        readyTimeoutMs: timeoutMs,
      }),
    );
  const env = await sandboxHandle.spacesd(timeoutMs);
  let isStopped = false;

  const session: ComputerSession = {
    image,
    async run(command, commandTimeoutMs) {
      const output = await env.sh(command, commandTimeoutMs ?? 60_000);
      return {
        command,
        exitCode: output.exit.code ?? null,
        stdout: new TextDecoder().decode(output.stdout),
        stderr: new TextDecoder().decode(output.stderr),
      };
    },
    async screenshot(name) {
      const capture = await env.screenshot(undefined);
      const bytes = Buffer.from(capture.image);
      const path = join(outputDir, `${name}.png`);
      writeFileSync(path, bytes);
      return {
        path,
        width: capture.width,
        height: capture.height,
        bytes: bytes.byteLength,
        sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
      };
    },
    async click(x, y) {
      await env.click(x, y);
    },
    async type(text) {
      await env.typeText(text);
    },
    async stop() {
      if (isStopped) return;
      isStopped = true;
      await sandboxHandle.delete_();
    },
  };
  return session;
}
