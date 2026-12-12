import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { commitMessage, planBranch } from "#src/capabilities/truth/application/commit-graph.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import type { ConductorConfig } from "#src/shared/config.ts";

export type GitPolicy = ConductorConfig["git"];

export interface SecretFinding {
  readonly path: string;
  readonly rule: string;
}

/** High-signal credential shapes; a generic assignment would flag fixtures. */
const SECRET_RULES: readonly { readonly rule: string; readonly pattern: RegExp }[] = [
  { rule: "private-key", pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/ },
  { rule: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { rule: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { rule: "github-pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { rule: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { rule: "openai-key", pattern: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { rule: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

export interface GitChange {
  readonly path: string;
  readonly status: string;
}

function run(root: string, args: readonly string[]): { code: number; stdout: string; stderr: string } {
  const outcome = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    code: outcome.exitCode,
    stdout: outcome.stdout.toString(),
    stderr: outcome.stderr.toString().trim(),
  };
}

function gitText(root: string, args: readonly string[]): string | null {
  const outcome = run(root, args);
  return outcome.code === 0 ? outcome.stdout.trim() : null;
}

/** Parses `status --porcelain -z`, including rename pairs. */
export function readGitChanges(root: string): GitChange[] | null {
  // `-uall` is required: the default collapses a new directory into one entry,
  // which would hide every file the step actually changed.
  const outcome = run(root, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  if (outcome.code !== 0) return null;
  const blocks = outcome.stdout.split("\0");
  const changes: GitChange[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block || block.length < 4) continue;
    const status = block.slice(0, 2);
    const path = block.slice(3);
    changes.push({ path, status });
    // A rename or copy carries the old path in the next NUL block. A rename
    // also removes it, so it is part of the change too.
    if (status.includes("R") || status.includes("C")) {
      index += 1;
      const origin = blocks[index];
      if (origin && status.includes("R")) changes.push({ path: origin, status });
    }
  }
  return changes;
}

function isEnginePath(path: string): boolean {
  return path === ".conductor" || path.startsWith(".conductor/");
}

/** Scans the exact files the step would commit. Never prints a secret. */
export function scanSecrets(
  root: string,
  paths: readonly string[],
  extraSecrets: readonly string[] = [],
): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const path of paths) {
    const body = readScanText(`${root}/${path}`);
    if (body === null) continue;
    if (body === UNREADABLE_FILE) {
      // Nobody can say what it holds, so it is kept out like a secret.
      findings.push({ path, rule: "unreadable-file" });
      continue;
    }
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(body)) findings.push({ path, rule: rule.rule });
    }
    for (const secret of extraSecrets) {
      if (secret.length >= 8 && body.includes(secret)) findings.push({ path, rule: "configured-secret" });
    }
  }
  return findings;
}

const UNREADABLE_FILE = Symbol("unreadable");

/** The text to search for secrets, or null when there is none: a missing, binary or very large file, or a folder. */
function readScanText(path: string): string | null | typeof UNREADABLE_FILE {
  if (!existsSync(path)) return null;
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > 2_000_000) return null;
    const body = readFileSync(path, "utf8");
    return body.includes("\0") ? null : body;
  } catch {
    return UNREADABLE_FILE;
  }
}

export interface CommitRequest {
  readonly root: string;
  readonly planId: string;
  readonly stepId: string;
  readonly stepKey: string;
  readonly title: string;
  readonly attempt: number;
  readonly evidenceHash: string;
  readonly acceptance: string;
  /** Only these paths may be committed; anything else dirty refuses the step. */
  readonly changedPaths: readonly string[];
  readonly extraSecrets?: readonly string[];
  readonly secretScan?: boolean;
  readonly db?: Database;
  readonly runId?: string | null;
  readonly now: number;
}

export type CommitOutcome =
  | { readonly committed: true; readonly commit: string; readonly tree: string; readonly changedPaths: string[] }
  | {
      readonly committed: false;
      readonly kind: "not_repo" | "dirty_unrelated" | "secret" | "nothing" | "failed";
      readonly reason: string;
    };

function commitFailure(
  kind: "not_repo" | "dirty_unrelated" | "secret" | "nothing" | "failed",
  reason: string,
): CommitOutcome {
  return { committed: false, kind, reason };
}

/**
 * Commits exactly one verified step. Unrelated dirty paths and a pre-staged
 * file are truth violations, not convenience: the commit would attribute
 * another writer's work to this step.
 */
export function commitStep(request: CommitRequest): CommitOutcome {
  if (gitText(request.root, ["rev-parse", "--is-inside-work-tree"]) !== "true") {
    return commitFailure("not_repo", `${request.root} is not a git work tree`);
  }
  const dirtyEntries = readGitChanges(request.root);
  if (!dirtyEntries) return commitFailure("failed", "git status could not be read");

  const ownedPaths = new Set(request.changedPaths);
  const indexPaths = (gitText(request.root, ["diff", "--cached", "--name-only"]) ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !isEnginePath(line) && !ownedPaths.has(line));
  if (indexPaths.length > 0) {
    return commitFailure("dirty_unrelated", `another change is already staged: ${indexPaths.slice(0, 10).join(", ")}`);
  }

  const foreignPaths = dirtyEntries
    .filter((change) => !isEnginePath(change.path) && !ownedPaths.has(change.path))
    .map((change) => change.path);
  if (foreignPaths.length > 0) {
    return commitFailure(
      "dirty_unrelated",
      `unrelated changes cannot be attributed to this step: ${foreignPaths.slice(0, 10).join(", ")}`,
    );
  }

  const candidates = request.changedPaths.filter((path) => {
    if (isEnginePath(path)) return false;
    if (existsSync(`${request.root}/${path}`)) return true;
    // A deleted tracked file still belongs to the step.
    return run(request.root, ["ls-files", "--error-unmatch", "--", path]).code === 0;
  });
  if (candidates.length === 0) return commitFailure("nothing", "the step changed no committable path");

  if (request.secretScan !== false) {
    const findings = scanSecrets(request.root, candidates, request.extraSecrets ?? []);
    if (findings.length > 0) {
      return commitFailure(
        "secret",
        `secret scan refused: ${findings.map((finding) => `${finding.rule} in ${finding.path}`).join("; ")}`,
      );
    }
  }

  const addOutcome = run(request.root, ["add", "--", ...candidates]);
  if (addOutcome.code !== 0) return commitFailure("failed", `git add failed: ${addOutcome.stderr}`);

  const stagedPaths = (gitText(request.root, ["diff", "--cached", "--name-only"]) ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !isEnginePath(line));
  if (stagedPaths.length === 0) return commitFailure("nothing", "nothing was staged");
  const outsidePaths = stagedPaths.filter((path) => !ownedPaths.has(path));
  if (outsidePaths.length > 0) {
    return commitFailure("dirty_unrelated", `staged paths outside the step: ${outsidePaths.slice(0, 10).join(", ")}`);
  }

  const message = commitMessage({
    planId: request.planId,
    stepId: request.stepId,
    stepKey: request.stepKey,
    title: request.title,
    attempt: request.attempt,
    evidenceHash: request.evidenceHash,
    acceptance: request.acceptance,
  });
  const commit = run(request.root, [
    "-c",
    "user.name=Conductor",
    "-c",
    "user.email=conductor@local",
    "commit",
    "-q",
    "-m",
    message,
  ]);
  if (commit.code !== 0) return commitFailure("failed", `git commit failed: ${commit.stderr}`);

  const commitHash = gitText(request.root, ["rev-parse", "HEAD"]);
  const treeHash = gitText(request.root, ["rev-parse", "HEAD^{tree}"]);
  if (!commitHash || !treeHash) return commitFailure("failed", "the commit could not be read back");
  const committedPaths = (gitText(request.root, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]) ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();

  if (request.db && request.stepId) {
    appendTruthEvent(request.db, {
      stepId: request.stepId,
      runId: request.runId ?? null,
      event: "step.committed",
      commitSha: commitHash,
      treeSha: treeHash,
      evidenceHash: request.evidenceHash,
      payload: { planId: request.planId, stepKey: request.stepKey, paths: committedPaths },
      now: request.now,
    });
  }
  return { committed: true, commit: commitHash, tree: treeHash, changedPaths: committedPaths };
}

export interface PushRequest {
  readonly root: string;
  readonly branch: string;
  readonly commit: string;
  /** When present, the branch must be exactly `conductor/<planId>`. */
  readonly planId?: string | undefined;
  readonly remote?: string;
  readonly policy: GitPolicy;
  /** The full suite passed on this exact commit. */
  readonly fullSuitePassed: boolean;
  readonly secretScanClean: boolean;
  readonly protectedPathsChanged?: readonly string[];
  readonly protectedApproved?: boolean;
  readonly force?: boolean;
  readonly delete?: boolean;
  readonly db?: Database;
  readonly stepId?: string | null;
  readonly runId?: string | null;
  readonly now: number;
}

export type PushOutcome =
  | { readonly pushed: true; readonly remote: string; readonly branch: string; readonly commit: string }
  | {
      readonly pushed: false;
      readonly kind:
        | "force"
        | "delete"
        | "suite"
        | "secret"
        | "protected_path"
        | "protected_branch"
        | "prefix"
        | "not_fast_forward"
        | "failed";
      readonly reason: string;
    };

function pushFailure(kind: Extract<PushOutcome, { pushed: false }>["kind"], reason: string): PushOutcome {
  return { pushed: false, kind, reason };
}

function shortBranch(branch: string): string {
  return branch.replace(/^refs\/heads\//, "");
}

/**
 * Publishes one plan branch. Force and delete are always refused; a protected
 * branch, a failed suite, a dirty secret scan and a non-fast-forward are each
 * named rather than retried.
 */
export function pushPlanBranch(request: PushRequest): PushOutcome {
  if (request.force) return pushFailure("force", "force pushes are never allowed");
  if (request.delete) return pushFailure("delete", "branch deletion is never allowed");
  if (!request.fullSuitePassed) return pushFailure("suite", "the full suite has not passed on this commit");
  if (!request.secretScanClean) return pushFailure("secret", "the secret scan is not clean");
  if ((request.protectedPathsChanged ?? []).length > 0 && request.protectedApproved !== true) {
    return pushFailure(
      "protected_path",
      `protected paths changed without approval: ${(request.protectedPathsChanged ?? []).slice(0, 10).join(", ")}`,
    );
  }

  const name = shortBranch(request.branch);
  if (request.policy.protectedBranches.includes(name) || name === "master" || name === "main") {
    return pushFailure("protected_branch", `${name} is a protected branch`);
  }
  if (!name.startsWith(request.policy.branchPrefix)) {
    return pushFailure("prefix", `${name} does not start with ${request.policy.branchPrefix}`);
  }
  if (request.planId !== undefined && name !== planBranch(request.planId)) {
    return pushFailure("prefix", `${name} does not carry plan ${request.planId}`);
  }

  const remoteName = request.remote ?? "origin";
  const remoteList = run(request.root, ["ls-remote", "--heads", remoteName, name]);
  if (remoteList.code !== 0) {
    return pushFailure("failed", `remote ${remoteName} is unreachable: ${remoteList.stderr}`);
  }
  const remoteCommit = remoteList.stdout.trim().split(/\s+/)[0] ?? "";
  if (remoteCommit) {
    const ancestryCheck = run(request.root, ["merge-base", "--is-ancestor", remoteCommit, request.commit]);
    if (ancestryCheck.code !== 0) {
      return pushFailure("not_fast_forward", `${remoteCommit} is not an ancestor of ${request.commit}`);
    }
  }

  const pushRun = run(request.root, ["push", "--porcelain", remoteName, `${request.commit}:refs/heads/${name}`]);
  if (pushRun.code !== 0) return pushFailure("failed", `git push failed: ${pushRun.stderr || pushRun.stdout}`);

  if (request.db) {
    appendTruthEvent(request.db, {
      stepId: request.stepId ?? null,
      runId: request.runId ?? null,
      event: "step.pushed",
      commitSha: request.commit,
      payload: { remote: remoteName, branch: name, commit: request.commit },
      now: request.now,
    });
  }
  return { pushed: true, remote: remoteName, branch: name, commit: request.commit };
}

export function shouldCommit(policy: GitPolicy): boolean {
  return policy.autoCommit === "onStep";
}

export function shouldPush(policy: GitPolicy, when: "step" | "plan"): boolean {
  if (policy.autoPush === "off") return false;
  return policy.autoPush === "onStep" ? when === "step" : when === "plan";
}
