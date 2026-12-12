import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scanSecrets } from "#src/capabilities/truth/application/git-policy.ts";
import { GATE_PATHS } from "#src/capabilities/truth/application/merge-referee.ts";
import { mainBranch } from "#src/capabilities/truth/application/plan-branch.ts";
import { openShellCommand } from "#src/runtime/program/project-command.ts";
import { asRecord, ulid } from "#src/shared/core.ts";
import { worktreesDir } from "#src/shared/state-dir.ts";

export interface ConflictRequest {
  readonly root: string;
  readonly branch: string;
  readonly target?: string;
  readonly now: number;
  readonly model?: ConflictModel;
  readonly modelName?: string;
  readonly mergirafCommand?: string;
  readonly lockfileCommand?: string;
  readonly gateCommand?: string;
  readonly gateTimeoutMs?: number;
  readonly maxAttempts?: number;
  readonly protectedPaths?: readonly string[];
}

export interface ConflictModel {
  resolve(prompt: string): Promise<unknown>;
}

export type ConflictFailure =
  | "not_repo"
  | "branch_missing"
  | "target_missing"
  | "protected_conflict"
  | "gate_file_conflict"
  | "mergiraf_missing"
  | "model_missing"
  | "invalid_output"
  | "lockfile_failed"
  | "secret"
  | "gate_failed"
  | "internal";

export type ConflictOutcome =
  | {
      readonly resolved: true;
      readonly commit: string;
      readonly ref: string;
      readonly files: readonly string[];
      readonly solvedByMergiraf: number;
      readonly solvedByModel: number;
    }
  | { readonly resolved: false; readonly kind: ConflictFailure; readonly reason: string; readonly detail?: string };

const LOCK_PATHS = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];
const MAX_REBASE_STEPS = 10;

interface GitRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function failure(kind: ConflictFailure, reason: string, detail?: string): ConflictOutcome {
  return detail === undefined ? { resolved: false, kind, reason } : { resolved: false, kind, reason, detail };
}

function git(root: string, args: readonly string[], extraEnv: Record<string, string> = {}): GitRun {
  const run = Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...extraEnv },
  });
  return { code: run.exitCode, stdout: run.stdout.toString().trim(), stderr: run.stderr.toString().trim() };
}

function gitText(root: string, args: readonly string[], extraEnv: Record<string, string> = {}): string | null {
  const run = git(root, args, extraEnv);
  return run.code === 0 ? run.stdout : null;
}

function conflictedPaths(worktree: string): string[] {
  const text = gitText(worktree, ["diff", "--name-only", "--diff-filter=U"]) ?? "";
  return text.split("\n").filter((path) => path.length > 0);
}

function hasConflictMarkers(body: string): boolean {
  return body.includes("<<<<<<< ") || (body.includes("=======") && body.includes(">>>>>>> "));
}

function syntaxError(path: string, body: string): string | null {
  if (hasConflictMarkers(body)) return "conflict markers remain";
  try {
    if (/\.(ts|tsx)$/.test(path)) {
      new Bun.Transpiler({ loader: path.endsWith(".tsx") ? "tsx" : "ts" }).transformSync(body);
    } else if (/\.(js|jsx|mjs|cjs)$/.test(path)) {
      new Bun.Transpiler({ loader: path.endsWith(".jsx") ? "jsx" : "js" }).transformSync(body);
    } else if (path.endsWith(".json")) {
      JSON.parse(body);
    }
  } catch (error) {
    return String(error);
  }
  return null;
}

function parseContent(input: unknown): string | null {
  const inputRecord = asRecord(input);
  if (!inputRecord) return null;
  const content = inputRecord["content"];
  return typeof content === "string" ? content : null;
}

function solveWithMergiraf(command: string, worktree: string, paths: readonly string[]): number {
  let solvedCount = 0;
  for (const path of paths) {
    const run = Bun.spawnSync([command, "solve", path], { cwd: worktree, stdout: "pipe", stderr: "pipe" });
    if (run.exitCode !== 0) continue;
    const body = readFileSync(join(worktree, path), "utf8");
    if (syntaxError(path, body)) continue;
    const addRun = git(worktree, ["add", "--", path]);
    if (addRun.code === 0) solvedCount += 1;
  }
  return solvedCount;
}

async function solveWithModel(
  request: ConflictRequest,
  worktree: string,
  paths: readonly string[],
): Promise<{ solved: number; failure: ConflictOutcome | null }> {
  const model = request.model;
  if (!model) {
    return { solved: 0, failure: failure("model_missing", "the conflict needs a model and none is configured") };
  }
  const maxAttempts = request.maxAttempts ?? 3;
  let solvedCount = 0;
  for (const path of paths) {
    const body = readFileSync(join(worktree, path), "utf8");
    let lastError = "";
    let isStored = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const prompt = [
        'Resolve this git conflict. Return JSON only: {"content":"the full resolved file"}.',
        "Do not leave conflict markers. The content must parse in its language.",
        `File: ${path}`,
        `Target branch: ${request.target ?? mainBranch(request.root)}`,
        lastError ? `Previous attempt failed validation: ${lastError}` : "",
        "Conflicted file:",
        body,
      ]
        .filter((line) => line.length > 0)
        .join("\n");
      let reply: unknown;
      try {
        reply = await model.resolve(prompt);
      } catch (error) {
        lastError = String(error);
        continue;
      }
      const content = parseContent(reply);
      if (content === null) {
        lastError = "reply is not {content: string}";
        continue;
      }
      const parseError = syntaxError(path, content);
      if (parseError) {
        lastError = parseError;
        continue;
      }
      writeFileSync(join(worktree, path), content);
      const addRun = git(worktree, ["add", "--", path]);
      if (addRun.code !== 0) {
        lastError = addRun.stderr;
        continue;
      }
      isStored = true;
      solvedCount += 1;
      break;
    }
    if (!isStored) {
      return {
        solved: solvedCount,
        failure: failure("invalid_output", `the model could not resolve ${path}`, lastError),
      };
    }
  }
  return { solved: solvedCount, failure: null };
}

/** Gives a worktree the packages of the main folder. One that is missing shows up as a failed gate. */
export function linkModules(root: string, worktree: string): void {
  for (const modulesDir of ["node_modules", "tools/typecheck/node_modules"]) {
    const source = join(root, modulesDir);
    const linkPath = join(worktree, modulesDir);
    if (existsSync(source) && existsSync(dirname(linkPath)) && !existsSync(linkPath))
      symlinkSync(source, linkPath, "dir");
  }
}

async function runGate(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number | null; output: string }> {
  const projectCommand = openShellCommand(command, cwd);
  const child = Bun.spawn(projectCommand.args, { cwd, env: projectCommand.env, stdout: "pipe", stderr: "pipe" });
  let hasTimedOut = false;
  const timer = setTimeout(() => {
    hasTimedOut = true;
    child.kill();
  }, timeoutMs);
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  clearTimeout(timer);
  projectCommand.close();
  return { code: hasTimedOut ? null : code, output: `${stdout}\n${stderr}`.slice(-4000) };
}

function protectedConflict(paths: readonly string[], request: ConflictRequest): ConflictOutcome | null {
  const gatePaths = new Set<string>(GATE_PATHS);
  const protectedPaths = new Set<string>(request.protectedPaths ?? []);
  for (const path of paths) {
    if (gatePaths.has(path)) {
      return failure(
        "gate_file_conflict",
        `${path} is a gate file`,
        "resolve gate changes with an approval, not a merge",
      );
    }
    if (protectedPaths.has(path)) {
      return failure("protected_conflict", `${path} is protected`, "protected paths need explicit approval");
    }
  }
  return null;
}

/**
 * Resolves conflicts on a detached branch. The original plan branch is never
 * moved; the caller receives the resolved commit and branch reference.
 */
export async function resolveConflicts(request: ConflictRequest): Promise<ConflictOutcome> {
  if (gitText(request.root, ["rev-parse", "--is-inside-work-tree"]) !== "true") {
    return failure("not_repo", `${request.root} is not a git work tree`);
  }
  const branchName = request.branch.replace(/^refs\/heads\//, "");
  const target = (request.target ?? mainBranch(request.root)).replace(/^refs\/heads\//, "");
  if (!gitText(request.root, ["rev-parse", "--verify", `refs/heads/${branchName}`])) {
    return failure("branch_missing", `branch ${branchName} does not exist`);
  }
  if (!gitText(request.root, ["rev-parse", "--verify", `refs/heads/${target}`])) {
    return failure("target_missing", `target ${target} does not exist`);
  }

  const worktree = join(worktreesDir(request.root), `conflict-${ulid(request.now)}`);
  const resolvedRef = `conductor-resolved-${ulid(request.now + 1)}`;
  mkdirSync(dirname(worktree), { recursive: true });
  const addRun = git(request.root, ["worktree", "add", "-b", resolvedRef, worktree, branchName]);
  if (addRun.code !== 0) return failure("internal", `cannot create the resolution worktree: ${addRun.stderr}`);
  linkModules(request.root, worktree);

  let shouldKeepRef = false;
  let mergirafCount = 0;
  let modelCount = 0;
  try {
    let rebaseRun = git(worktree, ["-c", "merge.conflictStyle=diff3", "rebase", target]);
    let roundCount = 0;
    while (rebaseRun.code !== 0) {
      roundCount += 1;
      if (roundCount > MAX_REBASE_STEPS) {
        git(worktree, ["rebase", "--abort"]);
        return failure("internal", `rebase still conflicts after ${MAX_REBASE_STEPS} rounds`);
      }
      const paths = conflictedPaths(worktree);
      if (paths.length === 0) {
        git(worktree, ["rebase", "--abort"]);
        return failure("internal", "rebase failed without conflicted paths", rebaseRun.stderr);
      }
      const protectedCheck = protectedConflict(paths, request);
      if (protectedCheck) {
        git(worktree, ["rebase", "--abort"]);
        return protectedCheck;
      }

      const lockPaths = paths.filter((path) => LOCK_PATHS.includes(path));
      if (lockPaths.length > 0) {
        const command = request.lockfileCommand ?? "bun install --lockfile-only --ignore-scripts";
        const projectCommand = openShellCommand(command, worktree);
        const lockRun = Bun.spawnSync(projectCommand.args, {
          cwd: worktree,
          env: projectCommand.env,
          stdout: "pipe",
          stderr: "pipe",
        });
        projectCommand.close();
        if (lockRun.exitCode !== 0) {
          git(worktree, ["rebase", "--abort"]);
          return failure("lockfile_failed", "lockfile regeneration failed", lockRun.stderr.toString().slice(-2000));
        }
        for (const path of lockPaths) git(worktree, ["add", "--", path]);
      }

      const pendingPaths = conflictedPaths(worktree);
      const solverPath = request.mergirafCommand ?? "mergiraf";
      const solverReady = solverPath.includes("/") ? existsSync(solverPath) : Bun.which(solverPath) !== null;
      if (pendingPaths.length > 0 && !solverReady) {
        git(worktree, ["rebase", "--abort"]);
        return failure(
          "mergiraf_missing",
          "Mergiraf is not installed",
          "install Mergiraf or pass mergirafCommand; do not send conflicts straight to a model",
        );
      }
      if (pendingPaths.length > 0) {
        mergirafCount += solveWithMergiraf(solverPath, worktree, pendingPaths);
      }
      const afterToolPaths = conflictedPaths(worktree);
      if (afterToolPaths.length > 0) {
        const model = await solveWithModel(request, worktree, afterToolPaths);
        modelCount += model.solved;
        if (model.failure) {
          git(worktree, ["rebase", "--abort"]);
          return model.failure;
        }
      }

      rebaseRun = git(worktree, ["-c", "core.editor=true", "rebase", "--continue"], { GIT_EDITOR: "true" });
    }

    const changed = git(worktree, ["diff", "--name-only", `${target}...HEAD`]);
    if (changed.code !== 0) return failure("internal", `cannot read the resolved diff: ${changed.stderr}`);
    const changedPaths = changed.stdout.split("\n").filter((path) => path.length > 0);
    const secrets = scanSecrets(worktree, changedPaths);
    if (secrets.length > 0) {
      return failure(
        "secret",
        `secret scan refused: ${secrets.map((entry) => `${entry.rule} in ${entry.path}`).join("; ")}`,
      );
    }

    const gate = await runGate(
      request.gateCommand ??
        "bun run lint:structure && bun run lint:imports && bun run lint:naming && bun run lint:strict && bun run typecheck:strict && bun test && bunx tsc --noEmit && bunx biome check .",
      worktree,
      request.gateTimeoutMs ?? 30 * 60_000,
    );
    if (gate.code !== 0) {
      return failure(
        "gate_failed",
        gate.code === null ? "the gate timed out" : `the gate exited ${gate.code}`,
        gate.output,
      );
    }

    const commit = gitText(worktree, ["rev-parse", "HEAD"]);
    if (!commit) return failure("internal", "the resolved tree has no HEAD");
    shouldKeepRef = true;
    return {
      resolved: true,
      commit,
      ref: resolvedRef,
      files: changedPaths,
      solvedByMergiraf: mergirafCount,
      solvedByModel: modelCount,
    };
  } finally {
    git(request.root, ["worktree", "remove", "--force", worktree]);
    if (!shouldKeepRef) {
      if (gitText(request.root, ["rev-parse", "--verify", `refs/heads/${resolvedRef}`])) {
        git(request.root, ["branch", "-D", resolvedRef]);
      }
    }
    rmSync(worktree, { recursive: true, force: true });
    git(request.root, ["worktree", "prune"]);
  }
}
