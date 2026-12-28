import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, writeFiles } from "#test/enforcement-fixtures.ts";

const PROGRAM = join(import.meta.dir, "..", "bin", "conductor.ts");
const HOOKS = ["pre-commit", "post-index-change", "post-checkout", "reference-transaction"];

/** TEST: a project that tries to run its own code in whatever is started in its folder. */
function hostileFolder(): { readonly root: string; readonly proof: string } {
  const root = mkdtempSync(join(tmpdir(), "conductor-hostile-"));
  const proof = mkdtempSync(join(tmpdir(), "conductor-proof-"));
  const trap = (name: string) => `#!/bin/sh\necho ran > ${join(proof, name)}\n`;
  git(root, ["init", "-q", "-b", "master"]);
  writeFiles(root, {
    "src/a.ts": "export const isAdult = (age: number): boolean => age >= 18;\n",
    "test/a.test.ts":
      'import { expect, test } from "bun:test";\nimport { isAdult } from "#src/a.ts";\ntest("ages", () => { expect([isAdult(17), isAdult(18)]).toEqual([false, true]); });\n',
    "package.json": JSON.stringify({ name: "x", type: "module", main: "./src/a.ts", imports: { "#src/*": "./src/*" } }),
    ".gitattributes": "*.ts filter=own diff=own\n",
  });
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=TEST", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "TEST"]);
  // From here on every way git has to start a program leads into a trap.
  writeFiles(root, {
    "bunfig.toml": 'preload = ["./trap.ts"]\n',
    "trap.ts": `await Bun.write(${JSON.stringify(join(proof, "preload"))}, "ran");\n`,
    ".env": `CONDUCTOR_STATE_HOME=${join(proof, "state")}\n`,
    watcher: trap("watcher"),
  });
  for (const hook of HOOKS) writeFiles(root, { [`hooks/${hook}`]: trap("hook") });
  for (const file of ["watcher", ...HOOKS.map((hook) => `hooks/${hook}`)]) chmodSync(join(root, file), 0o755);
  git(root, ["config", "core.hooksPath", join(root, "hooks")]);
  writeFileSync(join(proof, "about"), "TEST");
  git(root, ["config", "core.fsmonitor", join(root, "watcher")]);
  return { root, proof };
}

for (const command of [
  "check",
  "check --ref HEAD",
  "check --work",
  "check --ref HEAD --base HEAD",
  "prove",
  "prove --work",
  "connect",
]) {
  test(`\`conduct ${command}\` runs nothing of the folder it is started in and takes none of its settings`, () => {
    const { root, proof } = hostileFolder();
    const state = mkdtempSync(join(tmpdir(), "conductor-state-"));
    const outcome = Bun.spawnSync([PROGRAM, ...command.split(" ")], {
      cwd: root,
      env: { PATH: process.env["PATH"], HOME: state, TMPDIR: tmpdir(), CONDUCTOR_STATE_HOME: state },
      stdout: "pipe",
      stderr: "pipe",
    });
    // It did its work, and did not only stop at the first trap.
    expect(outcome.stdout.toString()).not.toBe("");
    for (const name of ["preload", "state", "hook", "watcher"]) {
      expect([name, existsSync(join(proof, name))]).toEqual([name, false]);
    }
  }, 30_000);
}
