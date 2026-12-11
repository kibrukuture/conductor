import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DECOY = `
import { appendFileSync, writeFileSync } from "node:fs";
const out = process.argv[2];
const mode = process.argv[3] ?? "hang";
const count = Number(process.argv[4] ?? "12");
writeFileSync(out, "");
for (let index = 0; index < count; index++) {
  const child = Bun.spawn(["sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  appendFileSync(out, child.pid + "\\n");
}
// One line once every child exists: the no-progress clock starts here, so a
// loaded machine cannot stop the tree before all children are recorded.
console.log("spawned " + count);
if (mode === "exit") process.exit(0);
await Bun.sleep(300000);
`;

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitDead(pids: readonly number[], timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isAlive(pid))) return true;
    await Bun.sleep(100);
  }
  return pids.every((pid) => !isAlive(pid));
}

export function readPids(path: string): number[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

export function decoyDir(): { dir: string; script: string; pids: string } {
  const dir = mkdtempSync(join(tmpdir(), "conductor-tree-"));
  const script = join(dir, "decoy.ts");
  writeFileSync(script, DECOY);
  return { dir, script, pids: join(dir, "pids.txt") };
}
