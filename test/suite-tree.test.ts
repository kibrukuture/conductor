import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcessTree } from "#scripts/suite-tree.ts";
import { decoyDir, readPids, waitDead } from "#test/suite-tree-fixtures.ts";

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
// Output tells the stall watchdog the parent is alive; this test is about reaping.
console.log("spawned " + child.pid);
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
