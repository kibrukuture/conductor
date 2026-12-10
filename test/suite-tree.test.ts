import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcessTree } from "#scripts/suite-tree.ts";

const DECOY = `
import { appendFileSync, writeFileSync } from "node:fs";
const out = process.argv[2];
const mode = process.argv[3] ?? "hang";
const count = Number(process.argv[4] ?? "12");
writeFileSync(out, "");
for (let index = 0; index < count; index++) {
  const child = Bun.spawn(["sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  appendFileSync(out, child.pid + "\\n");
}
if (mode === "exit") process.exit(0);
await Bun.sleep(300000);
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pids: readonly number[], timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isAlive(pid))) return true;
    await Bun.sleep(100);
  }
  return pids.every((pid) => !isAlive(pid));
}

function readPids(path: string): number[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function decoyDir(): { dir: string; script: string; pids: string } {
  const dir = mkdtempSync(join(tmpdir(), "conductor-tree-"));
  const script = join(dir, "decoy.ts");
  writeFileSync(script, DECOY);
  return { dir, script, pids: join(dir, "pids.txt") };
}

describe("the suite process tree", () => {
  test("a stalled tree with twelve workers is killed and leaves no process", async () => {
    const { dir, script, pids } = decoyDir();
    try {
      const started = Date.now();
      const outcome = await runProcessTree({
        args: ["bun", script, pids, "hang"],
        cwd: dir,
        label: "decoy",
        limitMs: 30_000,
        stallMs: 3_000,
        quiet: true,
      });
      expect(outcome.hasTimedOut).toBe(true);
      expect(Date.now() - started).toBeLessThan(10_000);
      const children = readPids(pids);
      expect(children.length).toBe(12);
      expect(await waitDead(children)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a worker that escapes into its own process group is still reaped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-tree-"));
    const script = join(dir, "escape.ts");
    const pids = join(dir, "pids.txt");
    writeFileSync(
      script,
      `
import { appendFileSync, writeFileSync } from "node:fs";
const out = process.argv[2];
const worker = 'import { appendFileSync } from "node:fs"; appendFileSync(String(process.env.CONDUCTOR_SUITE_RUN), process.pid + "\\n"); await Bun.sleep(300000);';
const child = Bun.spawn(["bun", "-e", worker], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
writeFileSync(out, child.pid + "\\n");
await Bun.sleep(1500);
process.exit(0);
`,
    );
    try {
      const outcome = await runProcessTree({
        args: ["bun", script, pids],
        cwd: dir,
        label: "escape",
        limitMs: 30_000,
        stallMs: 3_000,
        quiet: true,
      });
      expect(outcome.code).toBe(0);
      expect(outcome.survivors).toEqual([]);
      const children = readPids(pids);
      expect(children.length).toBe(1);
      expect(await waitDead(children)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a parent that exits early cannot leave its workers behind", async () => {
    const { dir, script, pids } = decoyDir();
    try {
      const outcome = await runProcessTree({
        args: ["bun", script, pids, "exit"],
        cwd: dir,
        label: "decoy-exit",
        limitMs: 30_000,
        stallMs: 3_000,
        quiet: true,
      });
      expect(outcome.hasTimedOut).toBe(false);
      const children = readPids(pids);
      expect(children.length).toBe(12);
      expect(await waitDead(children)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a normal command returns its exit code and is not killed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-tree-"));
    try {
      const ok = await runProcessTree({
        args: ["bun", "-e", "console.log('ok')"],
        cwd: dir,
        label: "ok",
        limitMs: 10_000,
        quiet: true,
      });
      expect(ok.code).toBe(0);
      expect(ok.hasTimedOut).toBe(false);
      expect(ok.failedFiles).toEqual([]);
      const fail = await runProcessTree({
        args: ["bun", "-e", "process.exit(3)"],
        cwd: dir,
        label: "fail",
        limitMs: 10_000,
        quiet: true,
      });
      expect(fail.code).toBe(3);
      expect(fail.hasTimedOut).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("the failed-file parser names the file and does not invent one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-tree-"));
    try {
      const output = "test/a.test.ts:\n(fail) a is broken\n";
      const outcome = await runProcessTree({
        args: ["sh", "-c", `printf '${output}'; exit 1`],
        cwd: dir,
        label: "parse",
        limitMs: 10_000,
        quiet: true,
      });
      expect(outcome.code).toBe(1);
      expect(outcome.failedFiles).toEqual(["test/a.test.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("the repeated kill canary", () => {
  test("five cycles of twenty-four workers leave no pid and no monotonic memory", async () => {
    const readings: number[] = [];
    for (let cycle = 0; cycle < 5; cycle++) {
      const { dir, script, pids } = decoyDir();
      try {
        const outcome = await runProcessTree({
          args: ["bun", script, pids, "hang", "24"],
          cwd: dir,
          label: `canary ${cycle}`,
          limitMs: 30_000,
          stallMs: 3_000,
          quiet: true,
        });
        expect(outcome.hasTimedOut).toBe(true);
        const children = readPids(pids);
        expect(children.length).toBe(24);
        expect(await waitDead(children)).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      Bun.gc(true);
      readings.push(process.memoryUsage().rss);
    }
    const first = readings[0] ?? 0;
    const last = readings[readings.length - 1] ?? 0;
    expect(last - first).toBeLessThan(150 * 1024 * 1024);
    // A real leak grows every cycle; allocator noise of a few MB is not a leak.
    const deltas = readings.slice(1).map((reading, index) => reading - (readings[index] ?? 0));
    const grewEveryCycle = deltas.every((delta) => delta > 4 * 1024 * 1024);
    expect(grewEveryCycle).toBe(false);
  }, 120_000);
});
