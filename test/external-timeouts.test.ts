import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertRepository,
  ExternalCommandError,
  runExternal,
  runExternalSync,
} from "#src/capabilities/truth/adapters/external-command.ts";
import { GitPlanRepo } from "#src/capabilities/truth/adapters/plan-pr.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "conductor-external-"));
}

function failureOf(fn: () => unknown): ExternalCommandError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ExternalCommandError) return error;
    throw error;
  }
  throw new Error("expected a typed external failure");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function repoDir(): string {
  const root = tempDir();
  const git = (args: string[]) => {
    const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  };
  git(["init", "-b", "master"]);
  git(["-c", "user.email=t@t", "-c", "user.name=T", "commit", "--allow-empty", "-m", "base"]);
  return root;
}

describe("external commands", () => {
  test("a slow command times out, is typed, and leaves no child", async () => {
    const dir = tempDir();
    const pidFile = join(dir, "pid");
    const error = failureOf(() =>
      runExternal("sh", ["-c", `echo $$ > ${pidFile}; exec sleep 5`], { cwd: dir, timeoutMs: 1_000 }),
    );
    expect(error.failure).toBe("timeout");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    await Bun.sleep(200);
    expect(isAlive(pid)).toBe(false);
  }, 15_000);

  test("the sync result also reports a timeout", () => {
    const result = runExternalSync("sh", ["-c", "exec sleep 5"], { timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(result.code).toBe(-1);
  });

  test("a root outside a repository fails fast with a typed reason", () => {
    const dir = tempDir();
    const error = failureOf(() => assertRepository(dir));
    expect(error.failure).toBe("not-a-repository");
    const started = Date.now();
    const repoError = failureOf(() => new GitPlanRepo(dir).branchHead("x"));
    expect(repoError.failure).toBe("not-a-repository");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("a non-zero command is a typed command failure", () => {
    const dir = tempDir();
    const error = failureOf(() => runExternal("sh", ["-c", "exit 3"], { cwd: dir }));
    expect(error.failure).toBe("command-failed");
  });

  test("a real repository still works through the bounded runner", () => {
    const root = repoDir();
    expect(() => assertRepository(root)).not.toThrow();
    const head = new GitPlanRepo(root).branchHead("master");
    expect(head).toMatch(/^[0-9a-f]{40}$/);
  });
});
