import { describe, expect, test } from "bun:test";
import { bringBase } from "#src/capabilities/truth/application/finish/bring-base.ts";
import { commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";

const LINES = ["one", "two", "three", "four", "five"];
const textOf = (lines: readonly string[]) => `${lines.join("\n")}\n`;

/** A plan and main that both moved since they parted. */
function parted(planFiles: Record<string, string>, mainFiles: Record<string, string>) {
  const root = fixtureRepo({ "a.txt": textOf(LINES), "b.txt": "b\n" });
  git(root, ["checkout", "-q", "-b", "conductor/p"]);
  writeFiles(root, planFiles);
  commitAll(root, "plan work");
  const planHead = git(root, ["rev-parse", "HEAD"]);
  git(root, ["checkout", "-q", "master"]);
  writeFiles(root, mainFiles);
  commitAll(root, "other work");
  return { root, planHead, main: git(root, ["rev-parse", "HEAD"]) };
}

describe("main moved while the plan was built", () => {
  test("nothing happens when the plan already holds all of main", () => {
    const { root } = parted({ "a.txt": "plan\n" }, { "b.txt": "main\n" });
    git(root, ["checkout", "-q", "conductor/p"]);
    git(root, ["merge", "-q", "--no-edit", "master"]);
    git(root, ["checkout", "-q", "master"]);
    const before = git(root, ["rev-parse", "conductor/p"]);
    expect(bringBase(root, "conductor/p", git(root, ["rev-parse", "master"]), "master")).toEqual({ kind: "current" });
    expect(git(root, ["rev-parse", "conductor/p"])).toBe(before);
  });

  test("work on different files is joined, and both stay", () => {
    const { root, planHead, main } = parted({ "a.txt": "plan\n" }, { "b.txt": "main\n" });
    const brought = bringBase(root, "conductor/p", main, "master");
    expect(brought.kind).toBe("joined");
    expect(git(root, ["show", "conductor/p:a.txt"])).toBe("plan");
    expect(git(root, ["show", "conductor/p:b.txt"])).toBe("main");
    expect(git(root, ["log", "-1", "--format=%P", "conductor/p"])).toBe(`${planHead} ${main}`);
  });

  test("the same lines: the branch has main's version, and the plan's change is kept as a patch", () => {
    const planLines = LINES.map((line) => (line === "three" ? "plan's three" : line));
    const mainLines = LINES.map((line) => (line === "three" ? "main's three" : line));
    const { root, planHead, main } = parted(
      { "a.txt": textOf(planLines), "new.txt": "plan's own\n" },
      { "a.txt": textOf(mainLines) },
    );
    const brought = bringBase(root, "conductor/p", main, "master");
    if (brought.kind !== "conflict") throw new Error(`expected a conflict, got ${brought.kind}`);
    expect(brought.paths).toEqual(["a.txt"]);
    expect(brought.patch).toContain("+plan's three");
    expect(git(root, ["show", "conductor/p:a.txt"])).toContain("main's three");
    expect(git(root, ["show", "conductor/p:a.txt"])).not.toContain("<<<<<<<");
    // What did not conflict is there already, and the plan's own commit is still in its history.
    expect(git(root, ["show", "conductor/p:new.txt"])).toBe("plan's own");
    expect(git(root, ["merge-base", "--is-ancestor", planHead, "conductor/p"])).toBe("");
  });

  test("a file main deleted and the plan changed is gone, and the patch still has the change", () => {
    const { root } = parted({ "b.txt": "plan's b\n" }, { "c.txt": "c\n" });
    git(root, ["rm", "-q", "b.txt"]);
    commitAll(root, "delete b");
    const brought = bringBase(root, "conductor/p", git(root, ["rev-parse", "master"]), "master");
    if (brought.kind !== "conflict") throw new Error(`expected a conflict, got ${brought.kind}`);
    expect(brought.patch).toContain("+plan's b");
    expect(git(root, ["ls-tree", "--name-only", "conductor/p"]).split("\n")).not.toContain("b.txt");
  });
});
