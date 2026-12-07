import { describe, expect, test } from "bun:test";
import { classifyPermission, type RiskTier, requestFromPayload, resolvePermission } from "#src/agent/policy.ts";

describe("permission risk policy", () => {
  const cases: { req: Parameters<typeof classifyPermission>[0]; tier: RiskTier; rule?: string }[] = [
    { req: { kind: "write", path: "src/foo.ts" }, tier: "auto" },
    { req: { kind: "edit", path: "docs/x.md" }, tier: "auto" },
    { req: { kind: "read", path: "package.json" }, tier: "auto" },
    { req: { kind: "shell", command: "bun test" }, tier: "auto" },
    { req: { kind: "shell", command: "bunx tsc --noEmit" }, tier: "auto" },
    { req: { kind: "shell", command: "git status" }, tier: "auto" },
    { req: { kind: "shell", command: "git commit -m 'wip'" }, tier: "auto" },
    { req: { kind: "shell", command: "git push origin main" }, tier: "deny", rule: "deny.push_default_branch" },
    { req: { kind: "shell", command: "git push --force origin feat" }, tier: "deny", rule: "deny.force_push" },
    { req: { kind: "shell", command: "git branch -D feature" }, tier: "deny", rule: "deny.delete_branch" },
    { req: { kind: "shell", command: "rm -rf /" }, tier: "deny", rule: "deny.root_delete" },
    { req: { kind: "shell", command: "gh pr merge 12" }, tier: "ask" },
    { req: { kind: "shell", command: "wrangler deploy" }, tier: "ask" },
    { req: { kind: "read", path: ".env" }, tier: "ask" },
    { req: { kind: "shell", command: "sudo rm /etc/hosts" }, tier: "ask" },
    { req: { kind: "merge_approval" }, tier: "ask" },
    { req: { kind: "something-new" }, tier: "ask" },
  ];

  for (const { req, tier, rule } of cases) {
    test(`${tier}: ${JSON.stringify(req)}`, () => {
      const verdict = classifyPermission(req);
      expect(verdict.tier).toBe(tier);
      if (rule) expect(verdict.rule).toBe(rule);
    });
  }

  test("safe mode auto-approves only the auto tier", () => {
    expect(resolvePermission({ kind: "write", path: "a.ts" }, "safe").action).toBe("approve");
    expect(resolvePermission({ kind: "shell", command: "gh pr merge 1" }, "safe").action).toBe("ask");
    expect(resolvePermission({ kind: "shell", command: "git push origin main" }, "safe").action).toBe("deny");
  });

  test("ask mode asks for everything that is not forbidden", () => {
    expect(resolvePermission({ kind: "write", path: "a.ts" }, "ask").action).toBe("ask");
    expect(resolvePermission({ kind: "shell", command: "git push origin main" }, "ask").action).toBe("deny");
  });

  test("all mode still refuses hard blocks and never auto-approves merges", () => {
    expect(resolvePermission({ kind: "write", path: "a.ts" }, "all").action).toBe("approve");
    expect(resolvePermission({ kind: "shell", command: "gh pr merge 1" }, "all").action).toBe("ask");
    expect(resolvePermission({ kind: "merge_approval" }, "all").action).toBe("ask");
    expect(resolvePermission({ kind: "shell", command: "git push --force origin main" }, "all").action).toBe("deny");
  });

  test("payload normalization reads command, path and tool fields", () => {
    const request = requestFromPayload({ tool: "bash", command: ["git", "push", "origin", "main"] });
    expect(request.kind).toBe("bash");
    expect(request.command).toBe("git push origin main");
    expect(classifyPermission(request).tier).toBe("deny");
  });
});
