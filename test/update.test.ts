import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateConductor } from "#src/app/cli/update.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "conductor-update-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(dir: string, ...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@t"];
  const run = Bun.spawnSync(["git", "-C", dir, ...identity, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

test("update takes the latest finished version, keeps a broken one out, and never touches a working copy", () => {
  const source = join(root, "source");
  const copy = join(root, "copy");
  mkdirSync(join(source, "tools", "typecheck"), { recursive: true });
  const manifest = JSON.stringify({ name: "x", version: "1.0.0" });
  for (const dir of [source, join(source, "tools", "typecheck")]) writeFileSync(join(dir, "package.json"), manifest);
  git(root, "init", "-q", "-b", "master", source);
  git(source, "add", "-A");
  git(source, "commit", "-q", "-m", "one");
  git(root, "clone", "-q", source, copy);
  const lines: string[] = [];
  const update = () => updateConductor((text) => lines.push(text), copy);

  expect(update()).toBe(0);
  expect(lines.at(-1)).toBe("Conductor is up to date.");

  writeFileSync(join(source, "new.txt"), "new");
  git(source, "add", "-A");
  git(source, "commit", "-q", "-m", "two");
  expect(update()).toBe(0);
  expect(lines.at(-1)).toBe("Conductor is updated, 1 change.");
  expect(git(copy, "rev-parse", "HEAD")).toBe(git(source, "rev-parse", "HEAD"));

  const working = git(copy, "rev-parse", "HEAD");
  writeFileSync(join(source, "package.json"), "{ broken");
  git(source, "commit", "-q", "-am", "three");
  expect(update).toThrow("could not be installed");
  expect(git(copy, "rev-parse", "HEAD")).toBe(working);

  writeFileSync(join(copy, "new.txt"), "mine");
  expect(update).toThrow("being worked on");
});
