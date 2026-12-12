import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createRunWorktree,
  deleteRunWorktree,
  mergeRunWorktree,
  reapOrphanWorktrees,
} from "#src/capabilities/runs/index.ts";
import { openProjectCommand } from "#src/runtime/program/project-command.ts";
import { isInside, legacyStateDir, worktreesDir } from "#src/shared/state-dir.ts";
import { git, seedCase } from "#test/worktree-reaper-fixtures.ts";

const NOW = 1_800_000_000_000;

/** A project with one installed package and nothing ignored but packages. */
function packageProject(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "outside-project-")));
  const files: Record<string, string> = {
    ".gitignore": "node_modules/\n",
    "package.json": '{"name":"app","dependencies":{"greeter":"1.0.0"}}',
    "main.ts": 'import { word } from "greeter";\nconsole.log(word);\n',
    "node_modules/greeter/package.json": '{"name":"greeter","version":"1.0.0","main":"index.js"}',
    "node_modules/greeter/index.js": 'exports.word = "hello";\n',
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  return root;
}

function runIn(worktree: string, script: string): { readonly code: number; readonly text: string } {
  const command = openProjectCommand({ args: [process.execPath, "-e", script], rootPath: worktree });
  const run = Bun.spawnSync(command.args, { cwd: worktree, env: command.env, stdout: "pipe", stderr: "pipe" });
  command.close();
  return { code: run.exitCode, text: run.stdout.toString() + run.stderr.toString() };
}

test("a run works outside the project and leaves nothing in it", () => {
  const root = packageProject();
  const seed = seedCase(root);
  const worktree = createRunWorktree(seed.db, { root, planId: seed.planId, runId: seed.runId, now: NOW });

  expect(isInside(root, worktree.path)).toBe(false);
  expect(isInside(worktreesDir(root), worktree.path)).toBe(true);
  expect(existsSync(join(root, ".conductor"))).toBe(false);

  deleteRunWorktree(seed.db, { root, runId: seed.runId, now: NOW, force: true });
  reapOrphanWorktrees(seed.db, { root, now: NOW });
  expect(existsSync(worktreesDir(root))).toBe(false);
  expect(existsSync(join(root, "node_modules", "greeter", "index.js"))).toBe(true);
  expect(git(root, ["status", "--porcelain"])).toBe("");
});

test("the project's packages work there, and cannot be changed from there", () => {
  const root = packageProject();
  const seed = seedCase(root);
  const { path } = createRunWorktree(seed.db, { root, planId: seed.planId, runId: seed.runId, now: NOW });

  expect(runIn(path, 'await import("./main.ts");').text).toContain("hello");
  if (process.platform === "darwin") {
    const planted = runIn(path, 'await Bun.write("../../node_modules/greeter/index.js", "planted");');
    expect(planted.code).not.toBe(0);
  }
  expect(runIn(path, 'await import("./main.ts");').text).toContain("hello");
  // Its own packages go into its own folder.
  mkdirSync(join(path, "node_modules", "greeter"), { recursive: true });
  writeFileSync(join(path, "node_modules", "greeter", "index.js"), 'exports.word = "own";\n');
  expect(runIn(path, 'await import("./main.ts");').text).toContain("own");
  deleteRunWorktree(seed.db, { root, runId: seed.runId, now: NOW, force: true });
});

test("a worktree begun inside the project is finished there, and its folder goes", async () => {
  const root = packageProject();
  const seed = seedCase(root);
  const path = join(legacyStateDir(root), "worktrees", seed.planId, seed.runId);
  const base = git(root, ["rev-parse", "HEAD"]);
  git(root, ["worktree", "add", "-q", "-b", `conductor/${seed.planId}-run-${seed.runId}`, path, base]);
  seed.db
    .query("UPDATE runs SET worktree_path = ?, base_commit = ?, status = 'succeeded' WHERE id = ?")
    .run(path, base, seed.runId);
  writeFileSync(join(path, "made.txt"), "made");
  git(path, ["add", "made.txt"]);
  git(path, ["commit", "-q", "-m", "made"]);

  const merge = await mergeRunWorktree(seed.db, { root, planId: seed.planId, runId: seed.runId, now: NOW });
  expect(merge.merged).toBe(true);
  expect(git(root, ["show", `conductor/${seed.planId}:made.txt`])).toBe("made");
  seed.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(seed.stepId);
  reapOrphanWorktrees(seed.db, { root, now: NOW });
  expect(existsSync(join(root, ".conductor"))).toBe(false);
});

test("what the owner keeps in a folder of that name is left alone", () => {
  const root = packageProject();
  const seed = seedCase(root);
  mkdirSync(join(root, ".conductor", "worktrees"), { recursive: true });
  writeFileSync(join(root, ".conductor", "notes.txt"), "mine");
  reapOrphanWorktrees(seed.db, { root, now: NOW });
  expect(lstatSync(join(root, ".conductor", "notes.txt")).isFile()).toBe(true);
});

test("the place has no space in its path and is never in the project", () => {
  const env = { HOME: homedir() };
  expect(worktreesDir(join(tmpdir(), "my app"), env)).not.toMatch(/\s/);
  expect(() => worktreesDir("/", env)).toThrow("must live outside");
});
