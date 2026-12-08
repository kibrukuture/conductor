import { z } from "zod";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";

export interface AcceptanceFinding {
  code: string;
  message: string;
  index?: number;
}

export interface AcceptanceLint {
  level: "ok" | "warn";
  findings: AcceptanceFinding[];
}

/** Raw acceptance JSON from a proposal or a tool call, decoded, never asserted. */
export const acceptanceSchema: z.ZodType<AcceptanceCriterion> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("command"),
    command: z.string(),
    cwd: z.string().optional(),
    timeoutMs: z.number().optional(),
    expectedExit: z.number().optional(),
    expectedStdout: z.string().optional(),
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
  }),
  z.object({ kind: z.literal("model"), rubric: z.string(), maxTokens: z.number().optional() }),
]);

export type AcceptanceCriterionShape = z.infer<typeof acceptanceSchema>;

export function decodeAcceptance(input: unknown): AcceptanceCriterion[] | null {
  const parsed = z.array(acceptanceSchema).safeParse(input ?? []);
  return parsed.success ? parsed.data : null;
}

const STRONG_RUNNERS = ["bun", "npm", "node", "docker", "tsc", "pytest", "go", "cargo", "make", "bash", "sh"];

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
    }
  });
  return { level: findings.length > 0 ? "warn" : "ok", findings };
}
