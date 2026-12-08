import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";

export interface RotatingWriterOptions {
  maxBytes?: number;
  keep?: number;
}

/** Appends lines and rotates to path.1, path.2 ... when the size limit is hit. */
export class RotatingFileWriter {
  private path: string;
  private maxBytes: number;
  private keep: number;

  constructor(path: string, options: RotatingWriterOptions = {}) {
    this.path = path;
    this.maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
    this.keep = Math.max(1, options.keep ?? 5);
  }

  write(line: string): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const size = existsSync(this.path) ? statSync(this.path).size : 0;
    const bytes = Buffer.byteLength(line);
    if (size > 0 && size + bytes > this.maxBytes) this.rotate();
    appendFileSync(this.path, line);
  }

  private rotate(): void {
    // Drop the oldest, shift every archive up by one, then move the live file.
    const archive = (n: number) => `${this.path}.${n}`;
    if (existsSync(archive(this.keep))) rmSync(archive(this.keep), { force: true });
    for (let i = this.keep - 1; i >= 1; i--) {
      if (existsSync(archive(i))) renameSync(archive(i), archive(i + 1));
    }
    if (existsSync(this.path)) renameSync(this.path, archive(1));
  }
}

export interface LoggerLike {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export function createRotatingLogger(path: string, options: RotatingWriterOptions = {}): LoggerLike {
  const writer = new RotatingFileWriter(path, options);
  const emit = (level: string, message: string, fields?: Record<string, unknown>) => {
    writer.write(`${JSON.stringify({ ts: new Date().toISOString(), level, msg: message, ...(fields ?? {}) })}\n`);
  };
  return {
    info: (message, fields) => emit("info", message, fields),
    warn: (message, fields) => emit("warn", message, fields),
    error: (message, fields) => emit("error", message, fields),
  };
}

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export function jsonLogger(level: string = "info"): Logger {
  const order = ["debug", "info", "warn", "error"];
  const min = order.indexOf(level) < 0 ? 1 : order.indexOf(level);
  const emit = (lvl: string, message: string, fields?: Record<string, unknown>) => {
    if (order.indexOf(lvl) < min) return;
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: lvl, msg: message, ...(fields ?? {}) }));
  };
  return {
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
  };
}

export const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
