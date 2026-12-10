/**
 * One process tree for a test pass. The child gets its own process group, and
 * every process it spawns is tracked three ways: the group, the pids a worker
 * reports through the run marker, and a sampled process table. A timeout, a
 * stall, a signal or a parent that exits early all reap the same set, so no
 * worker can outlive the pass. A no-progress watchdog stops a silent hang long
 * before the total ceiling.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ProcessTreeInput {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly label: string;
  readonly limitMs: number;
  readonly stallMs?: number;
  readonly env?: Record<string, string | undefined>;
  readonly quiet?: boolean;
}

export interface ProcessTreeOutcome {
  readonly code: number;
  readonly hasTimedOut: boolean;
  readonly failedFiles: readonly string[];
  readonly durationMs: number;
  /** Pids still alive after the reap. A non-empty list is a failed pass. */
  readonly survivors: readonly number[];
}

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly elapsedSec: number;
  readonly uid: number;
  readonly command: string;
}

const ANSI = /\x1b\[[0-9;]*m/g;
const FILE_HEADER = /^(test\/\S+\.test\.ts):$/;
const RUN_MARKER_ENV = "CONDUCTOR_SUITE_RUN";
const WORKER_FLAG = "--test-worker";
const SAMPLE_MS = 250;
const REAP_WAIT_MS = 2_000;

/** `dd-hh:mm:ss`, `hh:mm:ss` or `mm:ss`, as `ps -o etime=` prints it. */
export function parseElapsedSec(text: string): number {
  const [daysPart, clockPart] = text.includes("-") ? text.split("-") : ["0", text];
  const days = Number(daysPart);
  const parts = (clockPart ?? "0").split(":").map(Number);
  if (!Number.isFinite(days) || parts.some((part) => !Number.isFinite(part))) return 0;
  const [first = 0, second = 0, third = 0] = parts;
  const seconds = parts.length === 3 ? first * 3600 + second * 60 + third : first * 60 + second;
  return days * 86_400 + seconds;
}

function processTable(): ProcessRow[] {
  const listing = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,pgid=,etime=,uid=,args="], {
    stdout: "pipe",
    stderr: "ignore",
    timeout: 5_000,
    killSignal: "SIGKILL" as const,
  });
  if (listing.exitCode !== 0) return [];
  const rows: ProcessRow[] = [];
  for (const line of listing.stdout.toString().split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      elapsedSec: parseElapsedSec(match[4] ?? "0"),
      uid: Number(match[5]),
      command: match[6] ?? "",
    });
  }
  return rows;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid: number): void {
  if (pid <= 1 || pid === process.pid) return;
  // A worker leads its own group, so kill the group to take its children too.
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

export async function runProcessTree(input: ProcessTreeInput): Promise<ProcessTreeOutcome> {
  const startedAt = performance.now();
  const startedEpoch = Date.now() / 1000;
  const markerDir = mkdtempSync(join(tmpdir(), "conductor-suite-run-"));
  const markerFile = join(markerDir, "workers.pids");
  const ownUid = process.getuid?.() ?? -1;
  const child = Bun.spawn([...input.args], {
    cwd: input.cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
    env: { ...process.env, ...(input.env ?? {}), [RUN_MARKER_ENV]: markerFile },
  });
  const recorded = new Set<number>([child.pid]);
  const sample = () => {
    try {
      for (const line of readFileSync(markerFile, "utf8").split("\n")) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 1) recorded.add(pid);
      }
    } catch {
      // no worker loaded the preload yet
    }
    const rows = processTable();
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    // Descendants of anything already recorded, plus the child's own group.
    for (const pid of [...recorded]) {
      if (!byPid.has(pid)) continue;
      for (const row of rows) {
        if (row.ppid === pid || row.pgid === pid) recorded.add(row.pid);
      }
    }
    const elapsedSec = Date.now() / 1000 - startedEpoch;
    for (const row of rows) {
      if (row.uid !== ownUid) continue;
      if (!row.command.includes(WORKER_FLAG)) continue;
      // A worker that started after this run belongs to this run; the runner
      // owns the tree, so an escaped orphan is ours to reap.
      if (row.elapsedSec <= elapsedSec + 2) recorded.add(row.pid);
    }
  };
  const reap = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    sample();
    for (const pid of recorded) killPid(pid);
  };
  const onSignal = () => {
    reap();
    rmSync(markerDir, { recursive: true, force: true });
    process.exit(1);
  };
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.once(signal, onSignal);
  let lastOutputAt = performance.now();
  let hasTimedOut = false;
  const failed = new Set<string>();
  let currentFile = "";
  const decoder = new TextDecoder();
  let pending = "";
  const onText = (text: string) => {
    pending += text;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.replace(ANSI, "").trim();
      const header = FILE_HEADER.exec(line);
      if (header?.[1]) currentFile = header[1];
      if (line.startsWith("(fail)") && currentFile) failed.add(currentFile);
    }
  };
  const pump = async (stream: ReadableStream<Uint8Array> | undefined, sink: NodeJS.WriteStream) => {
    if (!stream) return;
    for await (const chunk of stream) {
      lastOutputAt = performance.now();
      if (!input.quiet) sink.write(chunk);
      onText(decoder.decode(chunk, { stream: true }));
    }
  };
  const stdoutPump = pump(child.stdout, process.stdout);
  const stderrPump = pump(child.stderr, process.stderr);
  const stallMs = input.stallMs ?? Math.min(180_000, Math.max(30_000, Math.round(input.limitMs / 5)));
  const sampler = setInterval(sample, SAMPLE_MS);
  const watchdog = setInterval(() => {
    if (performance.now() - lastOutputAt > stallMs) {
      hasTimedOut = true;
      if (!input.quiet) console.error(`${input.label} stalled for ${stallMs} ms; killing the tree`);
      reap();
    }
  }, Math.min(5_000, Math.max(100, Math.round(stallMs / 4))));
  const timer = setTimeout(() => {
    hasTimedOut = true;
    reap();
  }, input.limitMs);
  const code = await child.exited;
  clearTimeout(timer);
  clearInterval(watchdog);
  clearInterval(sampler);
  // A parent may exit while its workers still run, in their own group. Reap the
  // recorded set and wait until it is gone; a survivor fails the pass.
  reap();
  const deadline = Date.now() + REAP_WAIT_MS;
  while (Date.now() < deadline && [...recorded].some((pid) => pid !== child.pid && isAlive(pid))) {
    await Bun.sleep(50);
    reap();
  }
  const survivors = [...recorded].filter((pid) => pid !== process.pid && isAlive(pid));
  for (const signal of signals) process.removeListener(signal, onSignal);
  rmSync(markerDir, { recursive: true, force: true });
  await Promise.allSettled([stdoutPump, stderrPump]);
  if (survivors.length > 0) {
    console.error(`${input.label} leaked ${survivors.length} process(es): ${survivors.join(", ")}`);
  }
  return {
    code,
    hasTimedOut,
    failedFiles: [...failed],
    durationMs: Math.round(performance.now() - startedAt),
    survivors,
  };
}
