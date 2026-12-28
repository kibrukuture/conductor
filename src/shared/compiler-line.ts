import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SyncTransport } from "typescript/sync/transport";
import { ConductorError } from "#src/shared/core.ts";

/**
 * The line to the compiler, which is a program of its own. TypeScript leaves it to
 * whoever is not Node to bring one. Every message is three MessagePack fields:
 * what kind it is, the name of the question, and its content.
 */
const THREE_FIELDS = 0x93;
const SHORT_BYTES = 0xc4;
const LONG_BYTES = 0xc6;
const REQUEST = 1;
const RESPONSE = 4;
const REFUSAL = 5;
const LONGEST_SHORT = 255;

function bytesField(content: Uint8Array): Buffer {
  if (content.length <= LONGEST_SHORT) return Buffer.concat([Buffer.from([SHORT_BYTES, content.length]), content]);
  const head = Buffer.alloc(5);
  head[0] = LONG_BYTES;
  head.writeUInt32BE(content.length, 1);
  return Buffer.concat([head, content]);
}

export class CompilerLine implements SyncTransport {
  lastBytesSent = 0;
  lastBytesReceived = 0;
  private readonly child: Bun.Subprocess;
  private readonly toCompiler: number;
  private readonly fromCompiler: number;
  private readonly waiting = Buffer.allocUnsafe(1 << 16);
  private waitingStart = 0;
  private waitingEnd = 0;
  private isOpen = true;

  constructor(program: string, folder: string) {
    // Named pipes, because reading one waits without turning any wheels. The shell opens
    // both before it starts the program, so one that cannot start ends the line at once.
    const pipes = mkdtempSync(join(tmpdir(), "conductor-line-"));
    try {
      const [input, output] = [join(pipes, "in"), join(pipes, "out")];
      const made = Bun.spawnSync(["mkfifo", "-m", "600", input, output], { stderr: "pipe" });
      if (made.exitCode !== 0) throw new ConductorError("internal", made.stderr.toString().trim());
      this.child = Bun.spawn(
        ["/bin/sh", "-c", 'exec "$0" --api --cwd "$1" <"$2" >"$3"', program, folder, input, output],
        { env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      );
      this.child.unref();
      this.toCompiler = openSync(input, "w");
      this.fromCompiler = openSync(output, "r");
    } finally {
      rmSync(pipes, { recursive: true, force: true });
    }
  }

  requestSync(method: string, payload: string): string {
    return this.ask(method, Buffer.from(payload)).toString("utf8");
  }

  requestBinarySync(method: string, payload: Uint8Array): Uint8Array {
    return this.ask(method, payload);
  }

  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    closeSync(this.toCompiler);
    closeSync(this.fromCompiler);
    this.child.kill("SIGKILL");
  }

  private ask(method: string, payload: Uint8Array): Buffer {
    if (!this.isOpen) throw new ConductorError("internal", "the line to the compiler is closed");
    this.lastBytesSent = payload.length;
    this.send(
      Buffer.concat([Buffer.from([THREE_FIELDS, REQUEST]), bytesField(Buffer.from(method)), bytesField(payload)]),
    );
    if (this.readByte() !== THREE_FIELDS)
      throw new ConductorError("internal", "the compiler said something unreadable");
    const kind = this.readByte();
    const name = this.readField().toString("utf8");
    const answer = this.readField();
    this.lastBytesReceived = answer.length;
    if (kind === RESPONSE && name === method) return answer;
    const reason = kind === REFUSAL ? answer.toString("utf8") : `an answer of kind ${kind} to ${name}`;
    throw new ConductorError("internal", `the compiler could not answer ${method}: ${reason.slice(0, 500)}`);
  }

  private send(message: Buffer): void {
    for (let sent = 0; sent < message.length; ) sent += writeSync(this.toCompiler, message, sent);
  }

  private fill(): void {
    this.waitingStart = 0;
    this.waitingEnd = readSync(this.fromCompiler, this.waiting, 0, this.waiting.length, null);
    if (this.waitingEnd === 0) throw new ConductorError("internal", "the compiler stopped in the middle of its work");
  }

  private readByte(): number {
    if (this.waitingStart === this.waitingEnd) this.fill();
    const byte = this.waiting.readUInt8(this.waitingStart);
    this.waitingStart += 1;
    return byte;
  }

  private readField(): Buffer {
    const sizeBytes = { [SHORT_BYTES]: 1, 197: 2, [LONG_BYTES]: 4 }[this.readByte()];
    if (sizeBytes === undefined) throw new ConductorError("internal", "the compiler said something unreadable");
    let size = 0;
    for (let index = 0; index < sizeBytes; index += 1) size = size * 256 + this.readByte();
    return this.read(size);
  }

  private read(size: number): Buffer {
    // Its own memory: the compiler's client keeps views of what it is handed.
    const field = Buffer.allocUnsafeSlow(size);
    const ready = Math.min(size, this.waitingEnd - this.waitingStart);
    this.waiting.copy(field, 0, this.waitingStart, this.waitingStart + ready);
    this.waitingStart += ready;
    for (let filled = ready; filled < size; ) {
      const count = readSync(this.fromCompiler, field, filled, size - filled, null);
      if (count === 0) throw new ConductorError("internal", "the compiler stopped in the middle of its work");
      filled += count;
    }
    return field;
  }
}
