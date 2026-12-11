import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { runProcessTree } from "#scripts/suite-tree.ts";
import { decoyDir, readPids, waitDead } from "#test/suite-tree-fixtures.ts";

// Its own file: five sequential 3 s stalls are the longest test in the suite,
// and a separate file runs beside suite-tree.test.ts instead of after it.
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
