import { z } from "zod";
import { parseJson, toJson } from "#src/shared/core.ts";

const RESEARCH_TRIGGERS = [
  "unknown_api",
  "unknown_error",
  "version",
  "compatibility",
  "outage",
  "upgrade",
  "dependency_behaviour",
] as const;

export type ResearchTrigger = (typeof RESEARCH_TRIGGERS)[number];

interface TriggerRule {
  readonly trigger: ResearchTrigger;
  readonly pattern: RegExp;
}

/**
 * Text that means a fact must be looked up, not remembered. The patterns ask
 * for a fact ("which version", "unknown API", an error code) rather than any
 * mention of a library or a version number.
 */
const TRIGGER_RULES: readonly TriggerRule[] = [
  {
    trigger: "unknown_api",
    pattern: /\b(which|what|unknown|undocumented|missing)\s+(api|sdk|endpoint|method)\b/i,
  },
  { trigger: "unknown_api", pattern: /\b(api|sdk|endpoint)\s+(for|to|signature|contract)\b/i },
  {
    trigger: "unknown_error",
    pattern: /\b(unknown error|stack trace|error message|error code|ENOENT|ECONNREFUSED|ETIMEDOUT|EACCES)\b/,
  },
  { trigger: "unknown_error", pattern: /\b(TypeError|ReferenceError|SyntaxError|Segmentation fault|panic:)\b/ },
  {
    trigger: "version",
    pattern: /\b(which|what|latest|minimum|maximum|supported|pinned|current)\s+version\b/i,
  },
  { trigger: "version", pattern: /\bversion\s+(of|compatibility|mismatch|drift)\b/i },
  { trigger: "version", pattern: /\bv?\d+\.\d+\.\d+\b/ },
  { trigger: "compatibility", pattern: /\b(compatib\w*|breaking change|works with|supported on)\b/i },
  { trigger: "outage", pattern: /\b(outage|incident|status page|is down|service down|rate limit|50[234])\b/i },
  { trigger: "upgrade", pattern: /\b(upgrade|downgrade|migrate to|bump(ed)? .+ version)\b/i },
  {
    trigger: "dependency_behaviour",
    pattern: /\b(dependency|third[- ]party|upstream|library)\b.{0,40}\b(behavio(u)?r|bug|works?|supports?|issue)\b/i,
  },
  { trigger: "dependency_behaviour", pattern: /\b(npm|pnpm|yarn|bun add)\b.{0,40}\b(install|version|package)\b/i },
];

export function detectResearchTriggers(text: string): ResearchTrigger[] {
  const hits = TRIGGER_RULES.filter((rule) => rule.pattern.test(text)).map((rule) => rule.trigger);
  return [...new Set(hits)];
}

const EXCERPT_CHARS = 20;

/** What the agent writes down. Each problem says what is missing, because the agent reads it. */
const researchSchema = z.object({
  question: z.string().trim().min(1, "research needs a question"),
  sources: z
    .array(
      z.object({
        url: z.url({ protocol: /^https?$/, error: "a citation needs the http(s) address that was read" }),
        title: z.string(),
        excerpt: z
          .string()
          .trim()
          .min(EXCERPT_CHARS, "a citation needs the sentence that supports it, or nobody can check it"),
        accessedAt: z.string().refine((text) => !Number.isNaN(Date.parse(text)), "accessedAt is not a date"),
      }),
    )
    .min(1, "research needs at least one citation"),
  findings: z.string().trim().min(1, "research needs findings"),
});

/** Whether an artifact is the record of a research, and so has to hold citations. */
export function isResearchPath(path: string): boolean {
  return path.startsWith(".conductor/research/");
}

/** Why a saved research proves nothing, or null when every claim can be checked. */
export function findResearchProblem(text: string): string | null {
  const research = researchSchema.safeParse(parseJson(text));
  if (research.success) return null;
  return research.error.issues.map((issue) => `${issue.path.join(".") || "the record"}: ${issue.message}`).join("; ");
}

function safeName(text: string): string {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return name || "research";
}

/** The fixed artifact path a triggered step must produce. */
export function researchArtifactPath(stepKey: string): string {
  return `.conductor/research/${safeName(stepKey)}.json`;
}

/** The prompt block for a step whose facts are not known. */
export function researchInstruction(stepKey: string, triggers: readonly ResearchTrigger[]): string {
  return [
    "## Research first",
    `Triggers: ${triggers.join(", ")}.`,
    "Do not answer this from memory. Before changing code:",
    "- Use your own tools to read the primary source: vendor docs, changelog, the issue, the status page.",
    "- Cite every claim with the URL you actually read and the sentence that supports it.",
    `- Save the record to ${researchArtifactPath(stepKey)} with question, triggers, sources (url, title, excerpt, accessedAt) and findings.`,
    "- An uncited claim is a guess. Acceptance requires the saved artifact.",
  ].join("\n");
}

export function researchText(input: {
  title: string;
  description: string;
  acceptance?: unknown[] | undefined;
}): string {
  return `${input.title}\n${input.description}\n${toJson(input.acceptance ?? [])}`;
}
