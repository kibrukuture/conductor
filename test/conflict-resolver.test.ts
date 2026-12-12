import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ConflictModel, resolveConflicts } from "#src/capabilities/truth/index.ts";

const NOW = 1_700_000_000_000;

function git(cwd: string, args: string[]): string {
  const run = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

function write(root: string, path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function apply(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "change"]);
}

interface Repo {
  readonly root: string;
  readonly branch: string;
  readonly branchHead: string;
}

function repo(branchFiles: Record<string, string>, masterFiles: Record<string, string>): Repo {
  const root = mkdtempSync(join(tmpdir(), "conductor-conflict-"));
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  write(root, "src/value.ts", "export const value = 1;\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  git(root, ["checkout", "-q", "-b", "conductor/plan"]);
  apply(root, branchFiles);
  const branchHead = git(root, ["rev-parse", "HEAD"]);
  git(root, ["checkout", "-q", "master"]);
  apply(root, masterFiles);
  git(root, ["checkout", "-q", "conductor/plan"]);
  return { root, branch: "conductor/plan", branchHead };
}

function mergirafNoop(): string {
  const directory = mkdtempSync(join(tmpdir(), "conductor-mergiraf-noop-"));
  const path = join(directory, "mergiraf");
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, 0o755);
  return path;
}

function mergiraf(content: string): string {
  const directory = mkdtempSync(join(tmpdir(), "conductor-mergiraf-"));
  const path = join(directory, "mergiraf");
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = "solve" ]; then printf '%s' '${content}' > "$2"; exit 0; fi\nexit 1\n`);
  chmodSync(path, 0o755);
  return path;
}

interface FakeModel extends ConflictModel {
  calls(): number;
}

function model(contents: readonly string[]): FakeModel {
  let calls = 0;
  return {
    resolve() {
      const content = contents[Math.min(calls, contents.length - 1)] ?? "";
      calls += 1;
      return Promise.resolve({ content });
    },
    calls() {
      return calls;
    },
  };
}

function request(root: string, overrides: Record<string, unknown> = {}) {
  return {
    root,
    branch: "conductor/plan",
    target: "master",
    now: NOW,
    gateCommand: "true",
    ...overrides,
  };
}

describe("conflict resolver", () => {
  test("a clean rebase resolves without a model", async () => {
    const setup = repo({ "branch.txt": "branch\n" }, { "master.txt": "master\n" });
    const fake = model(["unused"]);
    const outcome = await resolveConflicts(request(setup.root, { model: fake }));
    expect(outcome.resolved).toBe(true);
    if (!outcome.resolved) return;
    expect(outcome.solvedByModel).toBe(0);
    expect(fake.calls()).toBe(0);
    expect(outcome.files).toContain("branch.txt");
    expect(git(setup.root, ["rev-parse", setup.branch])).toBe(setup.branchHead);
    expect(git(setup.root, ["show", `${outcome.ref}:branch.txt`])).toBe("branch");
  });

  test("Mergiraf solves a conflict before the model is called", async () => {
    const setup = repo(
      { "src/value.ts": "export const value = 2;\n" },
      { "src/value.ts": "export const value = 3;\n" },
    );
    const fake = model(["unused"]);
    const outcome = await resolveConflicts(
      request(setup.root, {
        model: fake,
        mergirafCommand: mergiraf("export const value = 4;\n"),
      }),
    );
    expect(outcome.resolved).toBe(true);
    if (!outcome.resolved) return;
    expect(outcome.solvedByMergiraf).toBe(1);
    expect(outcome.solvedByModel).toBe(0);
    expect(fake.calls()).toBe(0);
    expect(git(setup.root, ["show", `${outcome.ref}:src/value.ts`])).toBe("export const value = 4;");
    expect(git(setup.root, ["rev-parse", setup.branch])).toBe(setup.branchHead);
  });

  test("the model resolves the rest with syntax validation", async () => {
    const setup = repo(
      { "src/value.ts": "export const value = 2;\n" },
      { "src/value.ts": "export const value = 3;\n" },
    );
    const fake = model(["export const value = 5;\n"]);
    const outcome = await resolveConflicts(request(setup.root, { model: fake, mergirafCommand: mergirafNoop() }));
    expect(outcome.resolved).toBe(true);
    if (!outcome.resolved) return;
    expect(outcome.solvedByModel).toBe(1);
    expect(fake.calls()).toBe(1);
    expect(git(setup.root, ["show", `${outcome.ref}:src/value.ts`])).toBe("export const value = 5;");
  });

  test("conflict markers from the model are rejected and retried", async () => {
    const setup = repo(
      { "src/value.ts": "export const value = 2;\n" },
      { "src/value.ts": "export const value = 3;\n" },
    );
    const fake = model(["<<<<<<< HEAD\n2\n=======\n3\n>>>>>>> master\n"]);
    const outcome = await resolveConflicts(
      request(setup.root, { model: fake, mergirafCommand: mergirafNoop(), maxAttempts: 2 }),
    );
    expect(outcome.resolved).toBe(false);
    if (outcome.resolved) return;
    expect(outcome.kind).toBe("invalid_output");
    expect(fake.calls()).toBe(2);
    expect(git(setup.root, ["rev-parse", setup.branch])).toBe(setup.branchHead);
  });

  test("a failed gate blocks and leaves the branch untouched", async () => {
    const setup = repo(
      { "src/value.ts": "export const value = 2;\n" },
      { "src/value.ts": "export const value = 3;\n" },
    );
    const outcome = await resolveConflicts(
      request(setup.root, {
        model: model(["export const value = 5;\n"]),
        mergirafCommand: mergirafNoop(),
        gateCommand: "false",
      }),
    );
    expect(outcome.resolved).toBe(false);
    if (outcome.resolved) return;
    expect(outcome.kind).toBe("gate_failed");
    expect(git(setup.root, ["rev-parse", setup.branch])).toBe(setup.branchHead);
  });

  test("a gate-file conflict blocks before the model", async () => {
    const setup = repo({ "scripts/gate-checks.ts": "// branch\n" }, { "scripts/gate-checks.ts": "// master\n" });
    const fake = model(["unused"]);
    const outcome = await resolveConflicts(request(setup.root, { model: fake }));
    expect(outcome.resolved).toBe(false);
    if (outcome.resolved) return;
    expect(outcome.kind).toBe("gate_file_conflict");
    expect(fake.calls()).toBe(0);
  });

  test("a protected conflict blocks before the model", async () => {
    const setup = repo(
      { "src/value.ts": "export const value = 2;\n" },
      { "src/value.ts": "export const value = 3;\n" },
    );
    const fake = model(["unused"]);
    const outcome = await resolveConflicts(request(setup.root, { model: fake, protectedPaths: ["src/value.ts"] }));
    expect(outcome.resolved).toBe(false);
    if (outcome.resolved) return;
    expect(outcome.kind).toBe("protected_conflict");
    expect(fake.calls()).toBe(0);
  });

  test("a secret in the resolved file blocks", async () => {
    const setup = repo(
      { "src/value.ts": "export const value = 2;\n" },
      { "src/value.ts": "export const value = 3;\n" },
    );
    const token = `ghp_${"a".repeat(36)}`;
    const outcome = await resolveConflicts(
      request(setup.root, {
        model: model([`export const value = "${token}";\n`]),
        mergirafCommand: mergirafNoop(),
      }),
    );
    expect(outcome.resolved).toBe(false);
    if (outcome.resolved) return;
    expect(outcome.kind).toBe("secret");
  });

  test("a lockfile conflict is regenerated, not sent to the model", async () => {
    const setup = repo({ "bun.lock": "branch\n" }, { "bun.lock": "master\n" });
    const fake = model(["unused"]);
    const outcome = await resolveConflicts(
      request(setup.root, {
        model: fake,
        lockfileCommand: "printf 'lock-resolved\\n' > bun.lock",
        mergirafCommand: mergirafNoop(),
      }),
    );
    expect(outcome.resolved).toBe(true);
    if (!outcome.resolved) return;
    expect(fake.calls()).toBe(0);
    expect(git(setup.root, ["show", `${outcome.ref}:bun.lock`])).toBe("lock-resolved");
  });

  test("a conflict without a model or Mergiraf is a named failure", async () => {
    const setup = repo(
      { "src/value.ts": "export const value = 2;\n" },
      { "src/value.ts": "export const value = 3;\n" },
    );
    const outcome = await resolveConflicts(request(setup.root, { mergirafCommand: mergirafNoop() }));
    expect(outcome.resolved).toBe(false);
    if (outcome.resolved) return;
    expect(outcome.kind).toBe("model_missing");
  });

  test("a conflict without Mergiraf is a named failure", async () => {
    const setup = repo(
      { "src/value.ts": "export const value = 2;\n" },
      { "src/value.ts": "export const value = 3;\n" },
    );
    const outcome = await resolveConflicts(
      request(setup.root, { model: model(["export const value = 5;\n"]), mergirafCommand: "/nonexistent-mergiraf" }),
    );
    expect(outcome.resolved).toBe(false);
    if (outcome.resolved) return;
    expect(outcome.kind).toBe("mergiraf_missing");
  });

  test("a missing target is refused", async () => {
    const setup = repo({ "branch.txt": "b\n" }, { "master.txt": "m\n" });
    const outcome = await resolveConflicts(request(setup.root, { target: "absent" }));
    expect(outcome.resolved).toBe(false);
    if (outcome.resolved) return;
    expect(outcome.kind).toBe("target_missing");
  });
});
