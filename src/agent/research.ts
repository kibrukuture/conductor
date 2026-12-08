import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { ConductorError, toJson } from "#src/shared/core.ts";

export type ResearchTrigger =
  | "unknown_api"
  | "unknown_error"
  | "version"
  | "compatibility"
  | "outage"
  | "upgrade"
  | "dependency_behaviour";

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
    pattern: /\b(which|what|unknown|undocumented|isMissing)\s+(api|sdk|endpoint|method)\b/i,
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

export function needsResearch(text: string): boolean {
  return detectResearchTriggers(text).length > 0;
}

export interface ResearchSource {
  readonly url: string;
  readonly title: string;
  readonly excerpt: string;
  readonly accessedAt: string;
}

export interface ResearchRecord {
  readonly question: string;
  readonly triggers: readonly ResearchTrigger[];
  readonly sources: readonly ResearchSource[];
  readonly findings: string;
  readonly answer?: string;
}

export interface SavedResearch {
  readonly path: string;
  readonly hash: string;
  readonly record: ResearchRecord;
}

interface SourceRecord extends ResearchSource {
  readonly sha256: string;
}

interface StoredResearch {
  readonly version: 1;
  readonly question: string;
  readonly triggers: readonly ResearchTrigger[];
  readonly sources: readonly SourceRecord[];
  readonly findings: string;
  readonly answer?: string;
  readonly savedAt: string;
}

function sha256(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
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

function validateSource(source: ResearchSource): void {
  let url: URL;
  try {
    url = new URL(source.url);
  } catch {
    throw new ConductorError("invalid_input", `a citation is not a URL: ${source.url}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConductorError("invalid_input", `a citation must be http(s): ${source.url}`);
  }
  if (source.excerpt.trim().length < 20) {
    throw new ConductorError("invalid_input", `citation ${source.url} has no meaningful excerpt`);
  }
  if (Number.isNaN(Date.parse(source.accessedAt))) {
    throw new ConductorError("invalid_input", `citation ${source.url} has an invalid accessedAt`);
  }
}

/**
 * Saves the research as an artifact: question, triggers, each source with the
 * excerpt that supports the claim and its hash, and the findings. A citation
 * without an excerpt is refused, because it cannot be re-checked.
 */
export function saveResearch(
  research: ResearchRecord,
  options: { outputRoot: string; stepKey?: string; now?: number },
): SavedResearch {
  if (research.question.trim().length === 0) {
    throw new ConductorError("invalid_input", "research needs a question");
  }
  if (research.triggers.length === 0) {
    throw new ConductorError("invalid_input", "research needs at least one trigger");
  }
  if (research.sources.length === 0) {
    throw new ConductorError("invalid_input", "research needs at least one citation");
  }
  if (research.findings.trim().length === 0) {
    throw new ConductorError("invalid_input", "research needs findings");
  }
  for (const source of research.sources) validateSource(source);

  const sources: SourceRecord[] = research.sources.map((source) => ({
    ...source,
    sha256: sha256(source.excerpt),
  }));
  const storedResearch: StoredResearch = {
    version: 1,
    question: research.question,
    triggers: research.triggers,
    sources,
    findings: research.findings,
    ...(research.answer === undefined ? {} : { answer: research.answer }),
    savedAt: new Date(options.now ?? Date.now()).toISOString(),
  };
  const body = `${JSON.stringify(storedResearch, null, 2)}\n`;
  const base = resolve(options.outputRoot, ".conductor", "research");
  const name = options.stepKey
    ? `${safeName(options.stepKey)}.json`
    : `${safeName(research.question).slice(0, 48)}-${sha256(research.question).slice(0, 12)}.json`;
  const path = resolve(base, name);
  if (!path.startsWith(base + sep)) {
    throw new ConductorError("invalid_input", `research path escapes ${base}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  return { path, hash: sha256(body), record: research };
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

function isSource(input: unknown): input is SourceRecord {
  if (!isRecord(input)) return false;
  return (
    typeof input["url"] === "string" &&
    typeof input["title"] === "string" &&
    typeof input["excerpt"] === "string" &&
    typeof input["accessedAt"] === "string" &&
    typeof input["sha256"] === "string"
  );
}

function isStoredResearch(input: unknown): input is StoredResearch {
  if (!isRecord(input)) return false;
  return (
    input["version"] === 1 &&
    typeof input["question"] === "string" &&
    Array.isArray(input["triggers"]) &&
    Array.isArray(input["sources"]) &&
    input["sources"].every(isSource) &&
    typeof input["findings"] === "string"
  );
}

export function readResearch(path: string): StoredResearch {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isStoredResearch(parsed)) throw new ConductorError("invalid_input", `not a research artifact: ${path}`);
  return parsed;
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
