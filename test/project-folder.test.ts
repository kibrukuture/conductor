import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "#src/app/cli.ts";
import { homeProjects, ownerPlace } from "#src/app/owner-place.ts";
import { projectFolder } from "#src/app/project-folder.ts";
import { ensureProjectRepository } from "#src/capabilities/truth/index.ts";
import { messageOf } from "#test/checked-reads.ts";
import { git } from "#test/enforcement-fixtures.ts";

const homeDir = realpathSync(mkdtempSync(join(tmpdir(), "conductor-home-")));
const env = { HOME: homeDir, CONDUCTOR_STATE_HOME: join(homeDir, "state", "Conductor") };
afterAll(() => rmSync(homeDir, { recursive: true, force: true }));

function folder(...parts: string[]): string {
  const path = join(homeDir, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

describe("the folder the owner means", () => {
  const places = (proposal: string, words: string) => {
    try {
      return ownerPlace(proposal, words, env);
    } catch (error) {
      return messageOf(error);
    }
  };

  test("opens when the owner named it, also with swapped letters, and a new one below it", () => {
    folder("Desktop");
    expect(places("~/Desktop/todo-app", "a todo on my dekstop")).toBe(join(homeDir, "Desktop", "todo-app"));
    expect(places("~/Work/Tea Shop", "open my tea shop")).toBe(join(homeDir, "Work", "Tea Shop"));
    expect(places("~/Desktop", "what is new?")).toContain("did not name ~/Desktop");
  });

  test("private folders, all of the home folder and everything outside it stay closed", () => {
    const words = "open ssh .ssh library state conductor etc tmp home everything";
    for (const path of ["~/.ssh", "~/Library/Keychains", "~/state/Conductor/workspaces", "~/state"]) {
      expect(places(path, words)).toContain("stays closed");
    }
    for (const path of ["~", "/etc", "~/../tmp", "/"]) expect(places(path, words)).toContain("inside the home folder");
  });

  test("a link inside the home folder cannot lead out of it", () => {
    symlinkSync("/etc", join(homeDir, "settings"));
    expect(places("~/settings", "open my settings")).toContain("inside the home folder");
  });

  test("the owner's projects are found, but not where the system would ask for permission", () => {
    const shop = folder("Projects", "shop");
    git(shop, ["init", "-q"]);
    git(folder("Desktop", "draft"), ["init", "-q"]);
    expect(homeProjects(env, 10)).toContain(shop);
    expect(homeProjects(env, 10).join()).not.toContain("Desktop");
  });
});

describe("the folder Conductor works in", () => {
  test("a plain folder is used as it is, and so is the top of a git project", () => {
    const plain = folder("plain");
    expect(projectFolder(plain, env)).toBe(plain);
    const project = folder("project");
    git(project, ["init", "-q"]);
    expect(projectFolder(project, env)).toBe(project);
  });

  test("anywhere inside a git project it is the whole project", () => {
    const project = folder("project");
    git(project, ["init", "-q"]);
    expect(projectFolder(folder("project", "src", "deep"), env)).toBe(project);
  });

  test("the home folder, all above it and Conductor's own state open a folder of their own", () => {
    const shared = join(homeDir, "conductor-projects");
    for (const path of [homeDir, "/", folder("state"), folder("state", "Conductor", "workspaces")]) {
      expect(projectFolder(path, env)).toBe(shared);
    }
    expect(existsSync(shared)).toBe(true);
  });

  test("a home folder kept in git does not become the project of what is in it", () => {
    const gitHome = folder("git-home");
    git(gitHome, ["init", "-q"]);
    const plain = folder("git-home", "plain");
    expect(projectFolder(plain, { ...env, HOME: gitHome })).toBe(plain);
  });

  test("nothing is built in a folder of projects, and it stays as it was", async () => {
    const shelf = folder("shelf");
    git(folder("shelf", "one"), ["init", "-q"]);
    const reason = await ensureProjectRepository(shelf).catch(messageOf);
    expect(reason).toContain("many things of yours");
    expect(existsSync(join(shelf, ".git"))).toBe(false);
    expect(await ensureProjectRepository(homedir()).catch(messageOf)).toContain("not a project folder");
  });
});

test("help names every command, however it is asked for", async () => {
  const source = await Bun.file(new URL("../src/app/chat/menu-entry.ts", import.meta.url)).text();
  const chatCommands = [...source.matchAll(/label: "(\/\w+)"/g)].map((match) => match[1] ?? "");
  for (const argv of [["help"], ["--help"], ["-h"], ["run", "--help"]]) {
    const lines: string[] = [];
    expect(await runCli(argv, { out: (text) => lines.push(text) })).toBe(0);
    const text = lines.join("\n");
    for (const name of [...chatCommands, "run", "status", "check", "update", "stop", "resume", "doctor", "repair"]) {
      expect(text).toContain(name);
    }
    expect(text).toContain("Created by Kibru Kuture");
  }
});
