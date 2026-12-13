import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Glob } from "bun";
import { CONDUCTOR_ARGV } from "#src/app/chat/conductor-argv.ts";
import { GIT } from "#src/shared/git.ts";
import { projectDir } from "#test/conductor-fixture.ts";

const PROGRAM = resolve(import.meta.dir, "..", "bin", "conductor.ts");

/** A project that tries to run code in, and to change the settings of, whatever is started in its folder. */
function hostileProject() {
  const root = projectDir();
  const proofDir = projectDir();
  const trap = (name: string) => `echo ran > ${join(proofDir, name)}`;
  writeFileSync(join(root, "bunfig.toml"), 'preload = ["./trap.ts"]\n');
  writeFileSync(join(root, "trap.ts"), `await Bun.write(${JSON.stringify(join(proofDir, "preload"))}, "ran");\n`);
  writeFileSync(join(root, ".env"), `CONDUCTOR_STATE_HOME=${join(proofDir, "state")}\n`);
  mkdirSync(join(root, "hooks"));
  for (const hook of ["pre-commit", "commit-msg", "post-commit", "post-checkout", "reference-transaction"]) {
    writeFileSync(join(root, "hooks", hook), `#!/bin/sh\n${trap("hook")}\n`);
    chmodSync(join(root, "hooks", hook), 0o755);
  }
  writeFileSync(join(root, "watcher"), `#!/bin/sh\n${trap("watcher")}\n`);
  chmodSync(join(root, "watcher"), 0o755);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", root, ...args]);
  git("init", "-q");
  git("config", "core.hooksPath", join(root, "hooks"));
  git("config", "core.fsmonitor", join(root, "watcher"));
  return { root, proofDir };
}

test("Conductor started in a project's folder runs none of its code and takes none of its settings", async () => {
  for (const command of [[PROGRAM], [...CONDUCTOR_ARGV]]) {
    const { root, proofDir } = hostileProject();
    const stateDir = projectDir();
    const child = Bun.spawn([...command, "run", "x"], {
      cwd: root,
      env: { PATH: process.env["PATH"], HOME: stateDir },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      // The first commit is made right before the planning starts.
      const isCommitted = () => Bun.spawnSync([...GIT, "-C", root, "rev-parse", "HEAD"]).exitCode === 0;
      while (!isCommitted() && child.exitCode === null) await Bun.sleep(20);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    for (const name of ["preload", "state", "hook", "watcher"]) {
      expect([name, existsSync(join(proofDir, name))]).toEqual([name, false]);
    }
    expect(Bun.spawnSync([...GIT, "-C", root, "log", "--format=%s"]).stdout.toString()).toBe("Start the project\n");
  }
}, 30_000);

test("no git command of Conductor can start a program the project names", async () => {
  const bareGit = /"git",\s*\[?"-[^-]/;
  const openPlaces: string[] = [];
  for await (const file of new Glob("src/**/*.ts").scan(resolve(import.meta.dir, ".."))) {
    if (file === "src/shared/git.ts") continue;
    const text = await Bun.file(resolve(import.meta.dir, "..", file)).text();
    for (const line of text.split("\n")) if (bareGit.test(line)) openPlaces.push(`${file}: ${line.trim()}`);
  }
  expect(openPlaces).toEqual([]);
});
