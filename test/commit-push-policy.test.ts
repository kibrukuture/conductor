import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CommitRequest } from "#src/capabilities/truth/index.ts";
import { commitStep, validateCommit } from "#src/capabilities/truth/index.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;
const HASH = "a".repeat(64);

function git(cwd: string, args: string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${outcome.stderr.toString()}`);
  }
  return outcome.stdout.toString().trim();
}

function write(root: string, path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

interface Repo {
  readonly root: string;
  readonly base: string;
}

function repo(): Repo {
  const root = mkdtempSync(join(tmpdir(), "conductor-policy-"));
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "tester@local"]);
  git(root, ["config", "user.name", "Tester"]);
  write(root, "base.txt", "base");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  return { root, base: git(root, ["rev-parse", "HEAD"]) };
}

function request(root: string, paths: string[], overrides: Partial<CommitRequest> = {}): CommitRequest {
  return {
    root,
    planId: "01M98PLAN",
    stepId: "01M98STEP",
    stepKey: "policy-step",
    title: "policy step",
    attempt: 1,
    evidenceHash: HASH,
    acceptance: "bun test test/commit-push-policy.test.ts",
    changedPaths: paths,
    now: NOW,
    ...overrides,
  };
}

function seedStep(root: string): { db: ReturnType<typeof openDatabase>; stepId: string } {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws1','ws',?, '{}', ?, ?)",
  ).run(root, NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES ('se1','ws1','opencode','rt1','auto', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES ('pl1','se1',1,'p','g','active', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st1','pl1',1,'policy-step','policy','d','[]','[]','verifying', ?, ?)`,
  ).run(NOW, NOW);
  return { db, stepId: "st1" };
}

describe("commit policy", () => {
  test("commits exactly the step's paths with the machine message", () => {
    const target = repo();
    write(target.root, "src/a.ts", "a");
    const outcome = commitStep(request(target.root, ["src/a.ts"]));
    expect(outcome.committed).toBe(true);
    if (!outcome.committed) return;
    expect(outcome.changedPaths).toEqual(["src/a.ts"]);
    const message = git(target.root, ["log", "-1", "--format=%B"]);
    expect(validateCommit(message, "01M98PLAN")).toEqual([]);
    expect(git(target.root, ["log", "-1", "--format=%an <%ae>"])).toBe("Conductor <conductor@local>");
    expect(git(target.root, ["rev-parse", "HEAD^{tree}"])).toBe(outcome.tree);
  });

  test("an unrelated dirty file refuses the commit", () => {
    const target = repo();
    write(target.root, "src/a.ts", "a");
    write(target.root, "notes.txt", "someone else's work");
    const outcome = commitStep(request(target.root, ["src/a.ts"]));
    expect(outcome.committed ? "" : outcome.kind).toBe("dirty_unrelated");
    expect(git(target.root, ["rev-parse", "HEAD"])).toBe(target.base);
    expect(git(target.root, ["status", "--porcelain"])).toContain("notes.txt");
  });

  test("engine state under .conductor is never treated as owner dirt", () => {
    const target = repo();
    write(target.root, "src/a.ts", "a");
    write(target.root, ".conductor/evidence/manifest.json", "{}");
    const outcome = commitStep(request(target.root, ["src/a.ts"]));
    expect(outcome.committed).toBe(true);
    if (outcome.committed) {
      expect(outcome.changedPaths).toEqual(["src/a.ts"]);
      expect(git(target.root, ["status", "--porcelain"])).toContain(".conductor/");
    }
  });

  test("a secret in a changed file refuses the commit", () => {
    const target = repo();
    write(target.root, "src/config.ts", `export const key = "${"AKIA"}${"IOSFODNN7EXAMPLE"}";\n`);
    const outcome = commitStep(request(target.root, ["src/config.ts"]));
    expect(outcome.committed ? "" : outcome.kind).toBe("secret");
    expect(outcome.committed ? "" : outcome.reason).toContain("aws-access-key");
    expect(git(target.root, ["rev-parse", "HEAD"])).toBe(target.base);
  });

  test("another staged change refuses the commit", () => {
    const target = repo();
    write(target.root, "src/a.ts", "a");
    write(target.root, "src/b.ts", "b");
    git(target.root, ["add", "src/b.ts"]);
    const outcome = commitStep(request(target.root, ["src/a.ts"]));
    expect(outcome.committed ? "" : outcome.kind).toBe("dirty_unrelated");
    expect(outcome.committed ? "" : outcome.reason).toContain("already staged");
  });

  test("nothing changed is reported, not committed", () => {
    const target = repo();
    const outcome = commitStep(request(target.root, ["src/a.ts"]));
    expect(outcome.committed ? "" : outcome.kind).toBe("nothing");
  });

  test("a commit is written to the truth log when a database is supplied", () => {
    const target = repo();
    const seed = seedStep(target.root);
    write(target.root, "src/a.ts", "a");
    const outcome = commitStep(request(target.root, ["src/a.ts"], { db: seed.db, stepId: seed.stepId }));
    expect(outcome.committed).toBe(true);
    const events = checkedRows(
      z.object({ event: z.string(), commit_sha: z.string() }),
      seed.db.query("SELECT event, commit_sha FROM truth_events WHERE step_id = ?").all(seed.stepId),
    );
    expect(events.some((entry) => entry.event === "step.committed")).toBe(true);
    expect(events[0]?.commit_sha).toBe(outcome.committed ? outcome.commit : "");
  });
});

interface Remote {
  readonly bare: string;
}
