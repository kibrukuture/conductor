import { z } from "zod";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import { checkedJson } from "#src/shared/schema.ts";

export interface AcceptanceFinding {
  code: string;
  message: string;
  index?: number;
}

export interface AcceptanceLint {
  level: "ok" | "warn";
  findings: AcceptanceFinding[];
}

type JsonInput = string | number | boolean | null | JsonInput[] | { [key: string]: JsonInput };

const jsonInput: z.ZodType<JsonInput> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(jsonInput), z.record(z.string(), jsonInput)]),
);

/** Raw acceptance JSON from a proposal or a tool call, decoded, never asserted. */
export const acceptanceSchema: z.ZodType<AcceptanceCriterion> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("command"),
    command: z.string(),
    cwd: z.string().optional(),
    timeoutMs: z.number().optional(),
    expectedExit: z.number().optional(),
    expectedStdout: z.string().optional(),
    record: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("file"),
    path: z.string(),
    exists: z.boolean().optional(),
    contains: z.string().optional(),
    sha256: z.string().optional(),
  }),
  z.object({
    kind: z.literal("artifact"),
    path: z.string(),
    mediaType: z.string().optional(),
    minBytes: z.number().optional(),
    mustChange: z.boolean().optional(),
    baseline: z.string().optional(),
  }),
  z.object({ kind: z.literal("sql"), query: z.string(), expected: jsonInput.optional() }),
  z.object({
    kind: z.literal("event"),
    name: z.string(),
    filter: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    minCount: z.number().int().positive().optional(),
    sinceStepStart: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("model"), rubric: z.string(), maxTokens: z.number().optional() }),
]);

export type AcceptanceCriterionShape = z.infer<typeof acceptanceSchema>;

export function decodeAcceptance(input: unknown): AcceptanceCriterion[] | null {
  const parsed = z.array(acceptanceSchema).safeParse(input ?? []);
  return parsed.success ? parsed.data : null;
}

/** The criteria stored with a step or a plan. An unreadable list must never pass as "nothing to check". */
export function storedAcceptance(text: string | null | undefined): AcceptanceCriterion[] {
  return checkedJson(z.array(acceptanceSchema), text, []);
}

const STRONG_RUNNERS = ["bun", "bunx", "npm", "node", "docker", "tsc", "pytest", "go", "cargo", "make", "bash", "sh"];

/**
 * Whether a command proves something by running a program. Reading files proves
 * nothing about behaviour, and `||` can turn any failure into a pass.
 */
export function runsProgram(command: string): boolean {
  if (command.includes("||")) return false;
  return new RegExp(`(?:^|[;&|(\`])\\s*(?:${STRONG_RUNNERS.join("|")})\\s+\\S`).test(command);
}

function segments(command: string): string[] {
  return command
    .split(/&&|\|\||;|\|/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function startsWithRunner(segment: string, runner: string): boolean {
  return new RegExp(`^(?:sudo\\s+)?${runner}\\b`).test(segment);
}

/**
 * A check is only as good as what it proves. A grep-only command can pass on
 * the right words instead of working code, and a file check with no assertion
 * proves nothing.
 */
export function lintAcceptance(input: unknown): AcceptanceLint {
  if (input === undefined || input === null) {
    return { level: "warn", findings: [{ code: "no_criteria", message: "no acceptance criteria" }] };
  }
  const criteria = decodeAcceptance(input);
  if (criteria === null) {
    return {
      level: "warn",
      findings: [{ code: "invalid_criteria", message: "acceptance criteria are not valid" }],
    };
  }
  if (criteria.length === 0) {
    return { level: "warn", findings: [{ code: "no_criteria", message: "no acceptance criteria" }] };
  }
  const findings: AcceptanceFinding[] = [];
  criteria.forEach((criterion, index) => {
    if (criterion.kind === "command") {
      const parts = segments(criterion.command);
      const hasGrep = parts.some((part) => /(?:^|\s)grep\b/.test(part));
      const hasStrong = parts.some((part) => STRONG_RUNNERS.some((runner) => startsWithRunner(part, runner)));
      if (hasGrep && !hasStrong) {
        findings.push({
          code: "weak_command",
          index,
          message: "grep-only check: prefer running the real command (tests, build, container)",
        });
      }
    } else if (criterion.kind === "artifact") {
      if (!criterion.mediaType || criterion.minBytes === undefined) {
        findings.push({
          code: "weak_artifact",
          index,
          message: "artifact check needs a mediaType and a minBytes so it cannot pass on an empty file",
        });
      }
    } else if (criterion.kind === "file") {
      if (criterion.exists === undefined && criterion.contains === undefined && criterion.sha256 === undefined) {
        findings.push({ code: "weak_file", index, message: "file check has no exists, contains or sha256 assertion" });
      }
    } else if (criterion.kind === "sql") {
      if (!criterion.query.trim()) {
        findings.push({ code: "weak_sql", index, message: "sql check needs a query" });
      }
      if (criterion.expected === undefined) {
        findings.push({ code: "weak_sql", index, message: "sql check needs an expected scalar or row set" });
      }
      if (!/^\s*(select|with)\b/i.test(criterion.query)) {
        findings.push({ code: "weak_sql", index, message: "sql check must be one SELECT" });
      }
    } else if (criterion.kind === "event") {
      if (!criterion.name.trim()) {
        findings.push({ code: "weak_event", index, message: "event check needs an event name" });
      }
    }
  });
  return { level: findings.length > 0 ? "warn" : "ok", findings };
}

/**
 * A step that names something outside the process must prove the failing path
 * as well as the happy one. The vocabulary is deliberately small and literal:
 * a wrong match only asks for one more criterion, which is cheap.
 */
/** The boundary terms a step's text names, if any. */
export function boundaryTerms(text: string): string[] {
  const markers: string[] = [];
  for (const marker of [
    "http",
    "https",
    "webhook",
    "mcp",
    "oauth",
    "cli",
    "api",
    "endpoint",
    "route",
    "browser",
    "ui",
    "runtime",
    "server",
  ]) {
    if (new RegExp(`\\b${marker}\\b`, "i").test(text)) markers.push(marker);
  }
  return markers;
}

/** A criterion that asserts a rejection: a non-zero exit or a missing file. */
export function isNegativeCriterion(criterion: AcceptanceCriterion): boolean {
  if (criterion.kind === "command") return criterion.expectedExit !== undefined && criterion.expectedExit !== 0;
  if (criterion.kind === "file") return criterion.exists === false;
  return false;
}

export interface AcceptanceStep {
  readonly description: string;
  readonly acceptance?: unknown;
}

/**
 * The strong policy: base acceptance rules plus a required negative criterion
 * when the step names an external boundary. There is no separate warn path:
 * the caller turns findings into a refusal.
 */
export function lintStepAcceptance(
  acceptanceStep: AcceptanceStep,
  options: { requireNegative: boolean },
): AcceptanceLint {
  const base = lintAcceptance(acceptanceStep.acceptance);
  if (!options.requireNegative) return base;
  const boundaries = boundaryTerms(acceptanceStep.description);
  if (boundaries.length === 0) return base;
  const criteria = decodeAcceptance(acceptanceStep.acceptance) ?? [];
  if (criteria.some(isNegativeCriterion)) return base;
  return {
    level: "warn",
    findings: [
      ...base.findings,
      {
        code: "missing_negative",
        message: `step names ${boundaries.join(", ")}: add a criterion that proves the rejection path (a command with expectedExit, or a file with exists: false)`,
      },
    ],
  };
}
