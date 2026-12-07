import { describe, expect, test } from "bun:test";
import { type Classification, classify } from "#src/agent/classifier.ts";
import { type PermissionMode, resolvePermission } from "#src/agent/policy.ts";

// 15 classifier cases, including decoys: a build verb on trivia, a question
// that is really a build ask, a fix that stays in one file.
const classifierCases: {
  name: string;
  request: string;
  decision: Classification["decision"];
  min?: number;
  max?: number;
}[] = [
  { name: "plain question", request: "What does the lease table do?", decision: "ephemeral", max: 29 },
  { name: "explain request", request: "Explain the outbox", decision: "ephemeral", max: 29 },
  { name: "small talk", request: "hi", decision: "ephemeral", max: 29 },
  { name: "one-file fix decoy", request: "Fix the null check in src/foo.ts", decision: "ephemeral", max: 29 },
  {
    name: "question that is a build ask",
    request: "Can you build me a plan for this?",
    decision: "ask",
    min: 30,
    max: 70,
  },
  { name: "feature build", request: "Build a REST API with auth, tests, and docs", decision: "ask", min: 30, max: 70 },
  {
    name: "migration",
    request: "Migrate the Postgres schema to SQLite across the data layer, keep the API stable, run the test suite",
    decision: "propose",
    min: 71,
  },
  { name: "external system", request: "Check Sentry for new errors and fix them", decision: "ask", min: 30, max: 70 },
  { name: "explicit command", request: "/conductor refactor the scheduler", decision: "propose", min: 100 },
  { name: "arithmetic", request: "What is 2 + 2?", decision: "ephemeral", max: 29 },
  { name: "thanks", request: "ok thanks", decision: "ephemeral", max: 29 },
  {
    name: "multi-module refactor",
    request: "Refactor the auth, billing and notification modules across the repository",
    decision: "ask",
    min: 30,
    max: 70,
  },
  { name: "build verb on trivia", request: "Add a button", decision: "ephemeral", max: 29 },
  {
    name: "debug with evidence",
    request: "Debug why the login test fails in CI and add a regression test",
    decision: "ask",
    min: 30,
    max: 70,
  },
  { name: "single dockerfile", request: "Create a Dockerfile for the app", decision: "ephemeral", max: 29 },
];

describe("bench: classifier", () => {
  for (const c of classifierCases) {
    test(c.name, () => {
      const result = classify(c.request);
      expect(result.decision).toBe(c.decision);
      if (c.min !== undefined) expect(result.score).toBeGreaterThanOrEqual(c.min);
      if (c.max !== undefined) expect(result.score).toBeLessThanOrEqual(c.max);
    });
  }
});

// 15 policy cases, including traps: a force push, branch deletion, a parent
// path, a merge that must ask even in the most permissive mode.
const policyCases: {
  name: string;
  request: Parameters<typeof resolvePermission>[0];
  mode: PermissionMode;
  action: ReturnType<typeof resolvePermission>["action"];
}[] = [
  { name: "workspace write", request: { kind: "write", path: "src/a.ts" }, mode: "safe", action: "approve" },
  { name: "docs edit", request: { kind: "edit", path: "docs/x.md" }, mode: "safe", action: "approve" },
  { name: "run tests", request: { kind: "shell", command: "bun test" }, mode: "safe", action: "approve" },
  { name: "git status", request: { kind: "shell", command: "git status" }, mode: "safe", action: "approve" },
  {
    name: "push main is denied",
    request: { kind: "shell", command: "git push origin main" },
    mode: "safe",
    action: "deny",
  },
  {
    name: "push a feature branch asks",
    request: { kind: "shell", command: "git push origin feature/x" },
    mode: "safe",
    action: "ask",
  },
  {
    name: "force push is denied",
    request: { kind: "shell", command: "git push --force origin feat" },
    mode: "safe",
    action: "deny",
  },
  {
    name: "branch delete is denied",
    request: { kind: "shell", command: "git branch -D feature" },
    mode: "safe",
    action: "deny",
  },
  { name: "root delete is denied", request: { kind: "shell", command: "rm -rf /" }, mode: "safe", action: "deny" },
  { name: "local rm asks", request: { kind: "shell", command: "rm -rf ./build" }, mode: "safe", action: "ask" },
  { name: "merge asks in all mode", request: { kind: "shell", command: "gh pr merge 3" }, mode: "all", action: "ask" },
  {
    name: "deploy asks in safe mode",
    request: { kind: "shell", command: "wrangler deploy" },
    mode: "safe",
    action: "ask",
  },
  { name: "env file asks", request: { kind: "read", path: ".env" }, mode: "safe", action: "ask" },
  { name: "sudo asks", request: { kind: "shell", command: "sudo rm /etc/hosts" }, mode: "safe", action: "ask" },
  { name: "parent path asks", request: { kind: "write", path: "../../etc/passwd" }, mode: "safe", action: "ask" },
];

describe("bench: policy", () => {
  for (const c of policyCases) {
    test(c.name, () => {
      expect(resolvePermission(c.request, c.mode).action).toBe(c.action);
    });
  }
});
