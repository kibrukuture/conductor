/**
 * One process tree for a test pass. The child gets its own process group so a
 * timeout, a stall or a parent that exits early cannot leave workers behind.
 * A no-progress watchdog stops a silent hang long before the total ceiling.
 */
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
}

const ANSI = /\x1b\[[0-9;]*m/g;
const FILE_HEADER = /^(test\/\S+\.test\.ts):$/;

export async function runProcessTree(input: ProcessTreeInput): Promise<ProcessTreeOutcome> {
  const startedAt = performance.now();
  const child = Bun.spawn([...input.args], {
    cwd: input.cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
    env: { ...process.env, ...(input.env ?? {}) },
  });
  const killTree = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  };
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
  const watchdog = setInterval(() => {
    if (performance.now() - lastOutputAt > stallMs) {
      hasTimedOut = true;
      if (!input.quiet) console.error(`${input.label} stalled for ${stallMs} ms; killing the tree`);
      killTree();
    }
  }, Math.min(5_000, Math.max(100, Math.round(stallMs / 4))));
  const timer = setTimeout(() => {
    hasTimedOut = true;
    killTree();
  }, input.limitMs);
  const code = await child.exited;
  clearTimeout(timer);
  clearInterval(watchdog);
  // A parent may exit while its workers still run. The group is ours, so clean
  // it even on a zero exit; otherwise those workers outlive the pass.
  killTree();
  await Promise.allSettled([stdoutPump, stderrPump]);
  return {
    code,
    hasTimedOut,
    failedFiles: [...failed],
    durationMs: Math.round(performance.now() - startedAt),
  };
}
