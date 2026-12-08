import { textOf } from "#src/shared/core.ts";
export type RiskTier = "auto" | "ask" | "deny";

export type PermissionMode = "ask" | "safe" | "all";

export interface PermissionRequest {
  kind: string;
  command?: string | undefined;
  path?: string | undefined;
  tool?: string | undefined;
  raw?: unknown;
}

export interface RiskVerdict {
  tier: RiskTier;
  rule: string;
  reason: string;
}

interface Rule {
  id: string;
  tier: RiskTier;
  test(req: PermissionRequest): string | null;
  reason: string;
}

const text = (req: PermissionRequest): string => [req.command, req.path, req.tool, req.kind].filter(Boolean).join(" ");

/**
 * Ordered rules. The first match wins, so denials are checked before asks and
 * asks before auto-approvals.
 */
const RULES: Rule[] = [
  {
    id: "deny.push_default_branch",
    tier: "deny",
    test: (r) =>
      /git\s+push\b[^\n]*(?:\bmain\b|\bmaster\b|\bdefault\b)/i.test(text(r)) ? "push to default branch" : null,
    reason: "never push to the default branch",
  },
  {
    id: "deny.force_push",
    tier: "deny",
    test: (r) => (/(?:--force\b|--force-with-lease|\bforce[- ]push\b|\+refs\/)/i.test(text(r)) ? "force push" : null),
    reason: "never force push",
  },
  {
    id: "deny.delete_branch",
    tier: "deny",
    test: (r) => (/git\s+(?:branch\s+-D|push\b[^\n]*--delete)/i.test(text(r)) ? "branch deletion" : null),
    reason: "never delete branches",
  },
  {
    id: "deny.root_delete",
    tier: "deny",
    test: (r) =>
      /rm\s+-[a-z]*r[a-z]*f?[a-z]*\s+(?:\/|~|\$HOME)(?:\s|$)/i.test(text(r)) || /:\(\)\s*\{.*\}\s*;/.test(text(r))
        ? "recursive delete of root or home"
        : null,
    reason: "destructive delete outside the workspace",
  },
  {
    id: "ask.path_escape",
    tier: "ask",
    test: (r) => (r.path?.split(/[\\/]/).includes("..") ? "path with a parent segment" : null),
    reason: "a path that can leave the workspace needs a human",
  },
  {
    id: "ask.merge",
    tier: "ask",
    test: (r) => (/\b(?:git\s+merge|gh\s+pr\s+merge|merge)\b/i.test(text(r)) ? "merge" : null),
    reason: "merging needs a human",
  },
  {
    id: "ask.deploy",
    tier: "ask",
    test: (r) =>
      /\b(?:deploy|terraform\s+apply|kubectl\s+(?:apply|delete)|docker\s+push|npm\s+publish|bun\s+publish|wrangler\s+deploy|vercel\s+deploy|fly\s+deploy)\b/i.test(
        text(r),
      )
        ? "deploy or publish"
        : null,
    reason: "deploying changes the outside world",
  },
  {
    id: "ask.secrets",
    tier: "ask",
    test: (r) =>
      /(?:^|\/|\s)(?:\.env(?:\.[\w-]+)?|id_rsa|id_ed25519|credentials(?:\.json)?|\.npmrc|\.netrc|secrets?)(?:\s|$|\/)/i.test(
        text(r),
      )
        ? "secrets"
        : null,
    reason: "touching secrets needs a human",
  },
  {
    id: "ask.privileged",
    tier: "ask",
    test: (r) => (/\bsudo\b|\bchmod\s+[0-7]*7[0-7]*\b|\bchown\b/i.test(text(r)) ? "privileged command" : null),
    reason: "privileged commands need a human",
  },
  {
    id: "ask.destructive_kind",
    tier: "ask",
    test: (r) =>
      r.kind === "merge_approval" || r.kind === "budget_increase" || r.kind === "destructive_action" ? r.kind : null,
    reason: "irreversible or spend-related actions need a human",
  },
  {
    id: "auto.workspace_write",
    tier: "auto",
    test: (r) => (/^(?:write|edit|patch|create|mkdir|touch)$/i.test(r.kind) ? "workspace write" : null),
    reason: "file changes inside the workspace are bounded by the branch rules",
  },
  {
    id: "auto.read_only",
    tier: "auto",
    test: (r) =>
      /^(?:read|list|glob|grep|search|webfetch|websearch)$/i.test(r.kind) ||
      /^git\s+(?:status|diff|log|show|branch\s*$)/i.test(text(r))
        ? "read-only"
        : null,
    reason: "read-only actions do not change state",
  },
  {
    id: "auto.verify_loop",
    tier: "auto",
    test: (r) =>
      /^(?:test|build|lint|typecheck|check)$/i.test(r.kind) ||
      /^(?:bun|npm|pnpm|yarn)\s+(?:test|run\s+(?:test|lint|typecheck|build|check)|x\s+(?:tsc|biome))/i.test(text(r)) ||
      /^bunx\s+(?:tsc|biome|vitest|jest)\b/i.test(text(r)) ||
      /^(?:tsc|biome)\b/i.test(text(r))
        ? "verification command"
        : null,
    reason: "tests, builds and linters are safe to run",
  },
  {
    id: "auto.local_git",
    tier: "auto",
    test: (r) =>
      /^git\s+(?:add|commit|checkout\s+-b|switch\s+-c|stash|restore|reset\s+--hard\s+HEAD)\b/i.test(text(r)) &&
      !/push|merge|rebase/i.test(text(r))
        ? "local git"
        : null,
    reason: "local commits are reversible and stay on a conductor branch",
  },
];

/** Default verdict for an unrecognized request: ask. Silence is never consent. */
export const DEFAULT_VERDICT: RiskVerdict = {
  tier: "ask",
  rule: "default.unknown",
  reason: "unrecognized action needs a human",
};

export function classifyPermission(request: PermissionRequest): RiskVerdict {
  for (const rule of RULES) {
    if (rule.test(request)) return { tier: rule.tier, rule: rule.id, reason: rule.reason };
  }
  return DEFAULT_VERDICT;
}

export interface ResolvedVerdict extends RiskVerdict {
  /** What the configured mode does with this tier. */
  action: "approve" | "ask" | "deny";
}

export function resolvePermission(request: PermissionRequest, mode: PermissionMode = "safe"): ResolvedVerdict {
  const verdict = classifyPermission(request);
  // Merges, destructive actions and workspace-escaping paths are never
  // auto-approved, in any mode.
  const neverAuto =
    verdict.rule === "ask.merge" || verdict.rule === "ask.destructive_kind" || verdict.rule === "ask.path_escape";
  let action: ResolvedVerdict["action"];
  if (verdict.tier === "deny") {
    action = "deny";
  } else if (neverAuto) {
    action = "ask";
  } else if (mode === "ask") {
    action = "ask";
  } else if (mode === "all") {
    action = "approve";
  } else {
    action = verdict.tier === "auto" ? "approve" : "ask";
  }
  return { ...verdict, action };
}

export function requestFromPayload(payload: Record<string, unknown>): PermissionRequest {
  const kind = textOf(payload["kind"] ?? payload["tool"] ?? payload["permission"] ?? payload["type"] ?? "unknown");
  const command =
    typeof payload["command"] === "string"
      ? payload["command"]
      : Array.isArray(payload["command"])
        ? payload["command"].join(" ")
        : undefined;
  const path =
    typeof payload["path"] === "string"
      ? payload["path"]
      : Array.isArray(payload["paths"])
        ? payload["paths"].join(" ")
        : typeof payload["filePath"] === "string"
          ? payload["filePath"]
          : undefined;
  const tool =
    typeof payload["tool"] === "string"
      ? payload["tool"]
      : typeof payload["toolName"] === "string"
        ? payload["toolName"]
        : undefined;
  return { kind, command, path, tool, raw: payload };
}
