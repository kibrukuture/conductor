import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import { clamp } from "#src/shared/core.ts";

export interface PromptContext {
  artifactPaths?: string[] | undefined;
  files?: { path: string; content: string }[] | undefined;
  taskBody?: string | undefined;
  neighborSteps?: { key: string; title: string; status: string }[] | undefined;
  /** Written approach produced by the approach step, when the plan has one. */
  approachFile?: string | undefined;
  /** The chat is near its context limit; re-read the plan before acting. */
  contextPressure?: boolean | undefined;
  /** Conductor's own rule notes that apply to this step (never the project's). */
  skills?: string | undefined;
  /** Seven-section structured checkpoint for a handoff. */
  checkpoint?: string | undefined;
  /** Recalled memories for this step, already capped by the memory budget. */
  memory?: string | undefined;
  /** The step depends on an external fact; research first and cite it. */
  researchInstruction?: string | undefined;
  /** The step touches a user surface; exercise it and record what happened. */
  dogfoodInstruction?: string | undefined;
  /** The step kept failing; how Conductor wants this attempt approached. */
  repairOrders?: string | undefined;
}

export interface PreviousAttempt {
  summary: string;
  exitCode: number | null;
  outputTail: string;
  diff?: string;
}

export interface PromptInput {
  goal: string;
  step: { key: string; title: string; description: string };
  acceptance: AcceptanceCriterion[];
  constraints: string[];
  /** The plan as Conductor holds it: phase, rules, steps and their statuses. */
  plan?: string | undefined;
  context?: PromptContext | undefined;
  previousAttempt?: PreviousAttempt | undefined;
  notDo?: string[] | undefined;
  /** Conductor's rules on source code. Never cut: a rule left out is a failed check later. */
  codeRules?: string | undefined;
  verification: { command: string; expected: string };
}

export interface ComposeOptions {
  tokenBudget: number;
  secrets?: string[];
  /**
   * Delta mode drops the goal and constraints sections and keeps the step, its
   * acceptance, the plan summary, the last failure and the verification
   * command.
   */
  delta?: boolean;
  /**
   * Deliberate mode adds a short working discipline: write the approach first,
   * then review the diff and test edge cases before finishing. It is two lines,
   * not a restated plan.
   */
  deliberate?: boolean;
}

export interface PromptSection {
  name: string;
  tokens: number;
}

export interface ComposedPrompt {
  text: string;
  tokens: number;
  sections: PromptSection[];
  isRedacted: boolean;
}

const VERIFICATION_RESERVE = 300;

const SECTION_SHARES: { name: string; share: number }[] = [
  { name: "Goal", share: 0.1 },
  { name: "Current step", share: 0.15 },
  { name: "Acceptance criteria", share: 0.1 },
  { name: "Constraints", share: 0.1 },
  { name: "Relevant context", share: 0.35 },
  { name: "Previous attempt", share: 0.15 },
  { name: "What not to do", share: 0.05 },
];

/**
 * Step turns. The plan has its own section and share, so a long plan never
 * pushes the repair orders or the last failure out of the prompt.
 */
const DELTA_SECTIONS: { name: string; share: number }[] = [
  { name: "Current step", share: 0.25 },
  { name: "Acceptance criteria", share: 0.15 },
  { name: "Plan", share: 0.15 },
  { name: "Relevant context", share: 0.15 },
  { name: "Previous attempt", share: 0.25 },
  { name: "What not to do", share: 0.05 },
];

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /ghp_[A-Za-z0-9]{10,}/g,
  /github_pat_[A-Za-z0-9_]{10,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /Bearer\s+[A-Za-z0-9._-]+/g,
  /(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi,
];

export function redactSecrets(text: string, secrets: string[] = []): { text: string; isRedacted: boolean } {
  let isRedacted = false;
  let output = text;
  for (const secret of secrets) {
    if (!secret) continue;
    if (output.includes(secret)) {
      output = output.split(secret).join("[REDACTED]");
      isRedacted = true;
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, (match) => {
      isRedacted = true;
      const separator = match.search(/[:=]/);
      if (separator > 0 && /key|token|secret|password/i.test(match.slice(0, separator))) {
        return `${match.slice(0, separator + 1)} [REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return { text: output, isRedacted };
}

function renderAcceptance(criteria: AcceptanceCriterion[]): string {
  if (criteria.length === 0) return "No explicit acceptance criteria. The verification command below is authoritative.";
  return criteria
    .map((criterion) => {
      if (criterion.kind === "command") {
        return `- command: \`${criterion.command}\` (expected exit ${criterion.expectedExit ?? 0}${
          criterion.expectedStdout ? `, stdout contains ${JSON.stringify(criterion.expectedStdout)}` : ""
        })`;
      }
      if (criterion.kind === "file") {
        const bits = [`path ${criterion.path}`];
        if (criterion.exists !== undefined) bits.push(criterion.exists ? "must exist" : "must not exist");
        if (criterion.contains) bits.push(`must contain ${JSON.stringify(criterion.contains)}`);
        if (criterion.sha256) bits.push(`sha256 ${criterion.sha256}`);
        return `- file: ${bits.join(", ")}`;
      }
      if (criterion.kind === "artifact") {
        const bits = [`path ${criterion.path}`];
        if (criterion.mediaType) bits.push(criterion.mediaType);
        bits.push(`at least ${criterion.minBytes ?? 1} bytes`);
        if (criterion.mustChange) bits.push("must differ from the previousAttempt run");
        return `- artifact: ${bits.join(", ")}`;
      }
      if (criterion.kind === "sql") {
        return `- sql: \`${criterion.query}\`${criterion.expected === undefined ? " (at least one row)" : ` = ${JSON.stringify(criterion.expected)}`}`;
      }
      if (criterion.kind === "event") {
        const bits = [`event ${criterion.name}`];
        if (criterion.minCount !== undefined) bits.push(`at least ${criterion.minCount}`);
        if (criterion.filter) bits.push(`filter ${JSON.stringify(criterion.filter)}`);
        return `- event: ${bits.join(", ")}`;
      }
      return `- model judged: ${criterion.rubric}`;
    })
    .join("\n");
}

function renderContext(context: PromptContext | undefined): string {
  if (!context) return "(none)";
  const parts: string[] = [];
  if (context.taskBody) parts.push(context.taskBody);
  // First: the context is cut from its end, and these orders must survive.
  if (context.repairOrders) parts.push(`## How to approach this attempt\n${context.repairOrders}`);
  if (context.approachFile) parts.push(`Approach file: ${context.approachFile}`);
  if (context.contextPressure) {
    parts.push(
      "Context pressure: this chat is near its limit. Continue from the Plan section of this message, do not rely on memory.",
    );
  }
  if (context.skills) parts.push(`Conductor rules (apply these):\n${context.skills}`);
  if (context.checkpoint) parts.push(`## Checkpoint\n${context.checkpoint}`);
  if (context.memory) parts.push(`Relevant memory:\n${context.memory}`);
  if (context.researchInstruction) parts.push(context.researchInstruction);
  if (context.dogfoodInstruction) parts.push(context.dogfoodInstruction);
  if (context.neighborSteps?.length) {
    parts.push(
      `Plan neighbors:\n${context.neighborSteps.map((s) => `- ${s.key}: ${s.title} (${s.status})`).join("\n")}`,
    );
  }
  if (context.files?.length) {
    for (const file of context.files) parts.push(`File ${file.path}:\n\`\`\`\n${file.content}\n\`\`\``);
  }
  if (context.artifactPaths?.length) {
    parts.push(`Artifacts:\n${context.artifactPaths.map((p) => `- ${p}`).join("\n")}`);
  }
  return parts.length ? parts.join("\n\n") : "(none)";
}

function renderPrevious(previousAttempt: PreviousAttempt | undefined): string {
  if (!previousAttempt) return "(none)";
  const lines = [previousAttempt.summary];
  if (previousAttempt.exitCode !== null) lines.push(`Exit code: ${previousAttempt.exitCode}`);
  if (previousAttempt.outputTail) lines.push(`Last output:\n\`\`\`\n${previousAttempt.outputTail}\n\`\`\``);
  if (previousAttempt.diff)
    lines.push(`Diff since the last successful run:\n\`\`\`diff\n${previousAttempt.diff}\n\`\`\``);
  return lines.join("\n");
}

function truncateToTokens(text: string, maxTokens: number): string {
  const maxChars = Math.max(0, maxTokens * 4);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 20))}\n[...truncated]`;
}

export function composePrompt(input: PromptInput, options: ComposeOptions): ComposedPrompt {
  const budget = Math.max(VERIFICATION_RESERVE + 200, options.tokenBudget);
  const contentBudget = budget - VERIFICATION_RESERVE;
  const raw: Record<string, string> = {
    Goal: input.goal,
    "Current step": `${input.step.key}: ${input.step.title}\n\n${input.step.description}`,
    "Acceptance criteria": renderAcceptance(input.acceptance),
    Constraints: input.constraints.length ? input.constraints.map((c) => `- ${c}`).join("\n") : "(none)",
    Plan: input.plan ?? "(none)",
    "Relevant context": renderContext(input.context),
    "Previous attempt": renderPrevious(input.previousAttempt),
    "What not to do": input.notDo?.length ? input.notDo.map((c) => `- ${c}`).join("\n") : "(none)",
  };

  const sections: PromptSection[] = [];
  const blocks: string[] = [];
  let hasAnyRedacted = false;
  for (const { name, share } of options.delta ? DELTA_SECTIONS : SECTION_SHARES) {
    if ((name === "Previous attempt" || name === "Plan") && options.delta && raw[name] === "(none)") continue;
    const sectionBudget = Math.floor(contentBudget * share);
    const isRedacted = redactSecrets(raw[name] ?? "", options.secrets);
    if (isRedacted.isRedacted) hasAnyRedacted = true;
    const text = truncateToTokens(isRedacted.text, sectionBudget);
    sections.push({ name, tokens: estimateTokens(text) });
    blocks.push(`## ${name}\n${text}`);
  }

  const discipline = options.deliberate
    ? "\n\nDiscipline: write a 2-3 line approach before editing. After editing, review your diff and test edge cases, not just the happy path."
    : "";
  const verification = `## Verification\nRun exactly:\n\`\`\`\n${input.verification.command}\n\`\`\`\nExpected: ${input.verification.expected}\n\nRun it yourself before finishing. If it fails, fix the cause and run it again.${discipline}`;
  if (input.codeRules) {
    const codeRules = `## Code rules\n${input.codeRules}`;
    sections.push({ name: "Code rules", tokens: estimateTokens(codeRules) });
    blocks.push(codeRules);
  }
  const assembled = [...blocks, verification].join("\n\n");
  const final = redactSecrets(assembled, options.secrets);
  sections.push({ name: "Verification", tokens: estimateTokens(verification) });
  return {
    text: final.text,
    tokens: estimateTokens(final.text),
    sections,
    isRedacted: hasAnyRedacted || final.isRedacted,
  };
}

export function summarizeRun(summary: string, maxChars = 400): string {
  return clamp(summary.length, 0, maxChars) === summary.length ? summary : `${summary.slice(0, maxChars)}...`;
}
