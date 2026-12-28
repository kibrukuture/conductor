import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectCommand } from "#src/shared/closed-box/project-command.ts";
import { sandboxProfile } from "#src/shared/closed-box/sandbox-profile.ts";
import { ConductorError } from "#src/shared/core.ts";
import { git } from "#test/enforcement-fixtures.ts";

/** TEST: a made-up project next to files that are none of its business. */
function project() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "conductor-box-")));
  const root = join(top, "project");
  mkdirSync(join(root, "keys"), { recursive: true });
  writeFileSync(join(top, "neighbour.txt"), "TEST not yours");
  for (const name of [".env", "keys/server.pem", "service-account.json"]) writeFileSync(join(root, name), "TEST key");
  for (const name of [".env.example", "plain.txt"]) writeFileSync(join(root, name), "TEST open");
  git(root, ["init", "-q"]);
  return { top, root };
}

test("a copy without a name of its own uses the packages kept for its project, and leaves none behind under its own", () => {
  const { top, root } = project();
  const kept = (rootPath: string, packagesOf?: string) => {
    const command = openProjectCommand({ args: ["/bin/sh"], rootPath, packagesOf });
    command.close();
    return command.env["BUN_INSTALL_CACHE_DIR"];
  };
  const copies = ["one", "two"].map((name) => join(top, name));
  for (const copy of copies) mkdirSync(copy);
  expect(copies.map((copy) => kept(copy, root))).toEqual([kept(root), kept(root)]);
});

function run(root: string, line: string): { readonly code: number; readonly text: string } {
  const command = openProjectCommand({ args: ["/bin/sh", "-c", line], rootPath: root });
  const outcome = Bun.spawnSync(command.args, { cwd: root, env: command.env, stdout: "pipe", stderr: "pipe" });
  command.close();
  return { code: outcome.exitCode, text: outcome.stdout.toString() };
}

test("a project's own command reads and writes its project", () => {
  const { root } = project();
  expect(run(root, "cat plain.txt .env.example && touch made && ls made").text).toContain("TEST openTEST open");
});

test("no key of the project can be read, copied or renamed, so none can be sent away", () => {
  const { root } = project();
  for (const name of [".env", "keys/server.pem", "service-account.json"]) {
    expect(run(root, `cat ${name}`).text).not.toContain("TEST key");
    expect(run(root, `cp ${name} copied; cat copied`).text).not.toContain("TEST key");
    expect(run(root, `mv ${name} moved && cat moved`).text).not.toContain("TEST key");
  }
});

test("nothing outside the project is there for it", () => {
  const { top, root } = project();
  expect(run(root, `cat "${join(top, "neighbour.txt")}"`).text).toBe("");
  // On Linux the box has a /tmp of its own that is gone with it, so the write may seem to work in there.
  run(root, `touch "${join(top, "written")}"`);
  expect(existsSync(join(top, "written"))).toBe(false);
  expect(run(root, `ls "${homedir()}"`).text).toBe("");
  expect(run(root, "echo planted > .git/config").code).not.toBe(0);
});

test("it sees nothing of the environment it was started from", () => {
  const { root } = project();
  process.env["TEST_OWNER_KEY"] = "TEST from the owner";
  expect(run(root, "env").text).not.toContain("TEST_OWNER_KEY");
});

test("the box closes the owner's folders first, then opens the few it needs, and a path cannot add a rule", () => {
  const box = {
    readPaths: ["/p"],
    writePaths: ["/p/w"],
    keptPaths: ["/p/.git"],
    closeKeysIn: ["/p"],
    closedPorts: [7717, 443],
  };
  const profile = sandboxProfile(box);
  const placeOf = (rule: string) => {
    expect(profile).toContain(rule);
    return profile.indexOf(rule);
  };
  expect(placeOf('(allow file-read* (subpath "/p")')).toBeGreaterThan(placeOf('(deny file-read* (subpath "/Users")'));
  expect(placeOf('(deny file-write* (subpath "/p/.git"))')).toBeGreaterThan(placeOf("(allow file-write* "));
  // A service of this machine is closed everywhere, a web port only here: packages come from the web.
  placeOf('(deny network-outbound (remote ip "*:7717"))');
  placeOf('(deny network-outbound (remote ip "localhost:443"))');
  const evil = '/p") (allow file-write* (subpath "/';
  expect(() => sandboxProfile({ ...box, readPaths: [evil] })).toThrow(ConductorError);
});
