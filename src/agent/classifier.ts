import type { ClassificationDecision, SessionMode } from "#src/engine/store.ts";
import { clamp, hashString, mustExist } from "#src/shared/core.ts";

export const CLASSIFIER_VERSION = "rules-1";

export interface ClassifierThresholds {
  ask: number;
  propose: number;
}

export const DEFAULT_THRESHOLDS: ClassifierThresholds = { ask: 30, propose: 71 };

export interface ClassifierOptions {
  mode?: SessionMode;
  thresholds?: ClassifierThresholds;
  autoAccept?: boolean;
}

export interface ClassificationReason {
  rule: string;
  delta: number;
  matched: string;
  explanation: string;
}

export interface Classification {
  mode: SessionMode;
  score: number;
  decision: ClassificationDecision;
  reasons: ClassificationReason[];
  proposedSteps: number;
  classifierVersion: string;
  requestHash: string;
}

interface RuleMatch {
  delta: number;
  matched: string;
  explanation: string;
}

interface Rule {
  id: string;
  evaluate(text: string): RuleMatch | null;
}

const ACTION_VERB =
  /\b(build|implement|create|add|develop|ship|refactor|migrate|migration|integrate|integration|rewrite|port|fix|repair|debug|investigate|resolve|change|update|remove|delete|move|rename|write|test|run|check|verify)\b/i;

function firstMatch(text: string, pattern: RegExp): string | null {
  const match = pattern.exec(text);
  return match ? match[0] : null;
}

function countDeliverables(text: string): number {
  const parts = text
    .split(/\b(?:and|then)\b|[,;]\s*|\n\s*(?:\d+[.)]|[-*])\s*/i)
    .map((part) => part.trim())
    .filter((part) => part.length > 2);
  return Math.max(1, parts.length);
}

function sentenceCount(text: string): number {
  return text
    .split(/[.!?]\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean).length;
}

const RULES: Rule[] = [
  {
    id: "P1_explicit_command",
    evaluate(text) {
      const matched = firstMatch(text, /\/conductor\b/i);
      return matched ? { delta: 100, matched, explanation: "explicit /conductor command" } : null;
    },
  },
  {
    id: "P2_plan_language",
    evaluate(text) {
      const matched = firstMatch(text, /\b(plan|roadmap|design doc|break (?:this|it) down|proposal|milestones?)\b/i);
      return matched ? { delta: 20, matched, explanation: "planning language" } : null;
    },
  },
  {
    id: "P3_build_verb",
    evaluate(text) {
      const matched = firstMatch(
        text,
        /\b(build|implement|create|add|develop|ship|refactor|migrate|migration|integrate|integration|rewrite|port)\b/i,
      );
      return matched ? { delta: 20, matched, explanation: "build or change verb" } : null;
    },
  },
  {
    id: "P4_fix_verb",
    evaluate(text) {
      const matched = firstMatch(text, /\b(fix|repair|debug|investigate|resolve)\b/i);
      return matched ? { delta: 15, matched, explanation: "fix or investigation verb" } : null;
    },
  },
  {
    id: "P5_multi_deliverable",
    evaluate(text) {
      const count = countDeliverables(text);
      if (count < 2) return null;
      const delta = Math.min(20, 10 * (count - 1));
      return { delta, matched: `${count} deliverables`, explanation: "request names multiple deliverables" };
    },
  },
  {
    id: "P6_acceptance",
    evaluate(text) {
      const matched = firstMatch(
        text,
        /\b(acceptance|tests?|test suite|must pass|verify|criteria|coverage|regression)\b/i,
      );
      return matched ? { delta: 10, matched, explanation: "acceptance or verification language" } : null;
    },
  },
  {
    id: "P7_multi_file",
    evaluate(text) {
      const scope = firstMatch(
        text,
        /\b(across|all files|repo|repository|codebase|everywhere|module|layer|packages?)\b/i,
      );
      const paths = text.match(/(?:[\w.-]+\/)+[\w.-]+\.\w+/g) ?? [];
      if (scope) return { delta: 15, matched: scope, explanation: "repo-wide or multi-file scope" };
      if (paths.length >= 2)
        return { delta: 15, matched: paths.slice(0, 2).join(", "), explanation: "multiple file paths" };
      return null;
    },
  },
  {
    id: "P8_external_system",
    evaluate(text) {
      const matched = firstMatch(
        text,
        /\b(sentry|linear|slack|notion|github|jira|webhook|stripe|pagerduty|datadog)\b/i,
      );
      return matched ? { delta: 15, matched, explanation: "named external system" } : null;
    },
  },
  {
    id: "P9_waiting_on_external",
    evaluate(text) {
      const matched = firstMatch(text, /\b(when|watch|monitor|poll|wait for|on new|trigger)\b/i);
      return matched ? { delta: 10, matched, explanation: "work waits on external events" } : null;
    },
  },
  {
    id: "P10_structured_steps",
    evaluate(text) {
      const isNumbered = /^\s*\d+[.)]\s+/m.test(text);
      const isImperative = sentenceCount(text) >= 3;
      if (!isNumbered && !isImperative) return null;
      return {
        delta: 10,
        matched: isNumbered ? "numbered list" : "multiple imperative sentences",
        explanation: "request is structured as several steps",
      };
    },
  },
  {
    id: "P11_failure_evidence",
    evaluate(text) {
      const matched = firstMatch(
        text,
        /(```|traceback|\bat [\w.$]+\(|error:|exception|expected .* (?:received|actual)|\bFAIL\b|\bfails?\b)/i,
      );
      return matched ? { delta: 10, matched: matched.trim(), explanation: "failure evidence attached" } : null;
    },
  },
  {
    id: "P12_long_horizon",
    evaluate(text) {
      const matched = firstMatch(
        text,
        /\b(migrate|backfill|multi[- ]day|overnight|background|daemon|service|pipeline)\b/i,
      );
      return matched ? { delta: 10, matched, explanation: "long-running or multi-stage work" } : null;
    },
  },
  {
    id: "N1_pure_question",
    evaluate(text) {
      if (!text.trim().endsWith("?")) return null;
      if (ACTION_VERB.test(text)) return null;
      return { delta: -35, matched: "?", explanation: "a question with no action verb" };
    },
  },
  {
    id: "N2_explain_lookup",
    evaluate(text) {
      const matched = firstMatch(
        text,
        /\b(what|why|how|explain|describe|summari[sz]e|lookup|look up|difference between|meaning of)\b/i,
      );
      return matched ? { delta: -25, matched, explanation: "explanation or lookup request" } : null;
    },
  },
  {
    id: "N3_small_talk",
    evaluate(text) {
      const words = text.trim().split(/\s+/).filter(Boolean);
      if (words.length >= 8) return null;
      const matched = firstMatch(text, /\b(hi|hello|hey|thanks|thank you|good morning|how are you)\b/i);
      return matched ? { delta: -60, matched, explanation: "small talk" } : null;
    },
  },
  {
    id: "N4_single_file",
    evaluate(text) {
      const paths = text.match(/(?:[\w.-]+\/)+[\w.-]+\.\w+/g) ?? [];
      if (paths.length !== 1) return null;
      if (/\b(across|all files|repo|codebase|module|layer)\b/i.test(text)) return null;
      return { delta: -15, matched: paths[0] ?? "", explanation: "single file mentioned" };
    },
  },
  {
    id: "N5_quick_language",
    evaluate(text) {
      const matched = firstMatch(text, /\b(quick|quickly|just|one[- ]liner|tiny|small)\b/i);
      return matched ? { delta: -10, matched, explanation: "explicitly quick request" } : null;
    },
  },
  {
    id: "N6_one_turn",
    evaluate(text) {
      const matched = firstMatch(text, /\b(answer|one question|in one (?:turn|message)|no code)\b/i);
      return matched ? { delta: -15, matched, explanation: "explicitly one-turn request" } : null;
    },
  },
  {
    id: "N7_no_action",
    evaluate(text) {
      if (ACTION_VERB.test(text)) return null;
      return { delta: -10, matched: "no action verb", explanation: "nothing to execute" };
    },
  },
];

export function classify(request: string, options: ClassifierOptions = {}): Classification {
  const mode = options.mode ?? "auto";
  const thresholds = options.thresholds ?? DEFAULT_THRESHOLDS;
  const text = request ?? "";
  const requestHash = hashString(text.trim().replace(/\s+/g, " ").toLowerCase());

  const explicit = mustExist(RULES[0], "rule").evaluate(text);
  const matches: { rule: string; match: RuleMatch }[] = [];
  if (explicit) {
    matches.push({ rule: mustExist(RULES[0], "rule").id, match: explicit });
  } else {
    for (const rule of RULES.slice(1)) {
      const match = rule.evaluate(text);
      if (match) matches.push({ rule: rule.id, match });
    }
    const hasAction = matches.some((m) => m.rule === "P3_build_verb" || m.rule === "P4_fix_verb");
    const filtered = hasAction
      ? matches.filter((m) => !["N1_pure_question", "N2_explain_lookup", "N7_no_action"].includes(m.rule))
      : matches;
    matches.length = 0;
    matches.push(...filtered);
  }

  const rawScore = matches.reduce((sum, m) => sum + m.match.delta, 0);
  const score = clamp(rawScore, 0, 100);
  const reasons: ClassificationReason[] = matches.map((m) => ({
    rule: m.rule,
    delta: m.match.delta,
    matched: m.match.matched,
    explanation: m.match.explanation,
  }));

  const deliverableReason = reasons.find((r) => r.rule === "P5_multi_deliverable");
  const deliverables = deliverableReason ? countDeliverables(text) : 1;
  const proposedSteps = clamp(
    1,
    12,
    2 +
      deliverables +
      (reasons.some((r) => r.rule === "P7_multi_file") ? 1 : 0) +
      (reasons.some((r) => r.rule === "P12_long_horizon") ? 2 : 0),
  );

  let decision: ClassificationDecision;
  if (mode === "off") {
    decision = "disabled";
  } else if (mode === "on" && score >= thresholds.ask) {
    decision = options.autoAccept ? "attached" : "ask";
  } else if (score >= thresholds.propose) {
    decision = options.autoAccept ? "attached" : "propose";
  } else if (score >= thresholds.ask) {
    decision = options.autoAccept ? "attached" : "ask";
  } else {
    decision = "ephemeral";
  }

  return {
    mode,
    score,
    decision,
    reasons,
    proposedSteps,
    classifierVersion: CLASSIFIER_VERSION,
    requestHash,
  };
}
