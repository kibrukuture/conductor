import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { estimateTokens } from "#src/agent/prompt.ts";

export interface Skill {
  name: string;
  description: string;
  body: string;
  path: string;
}

/** Conductor's own rule notes ship with Conductor; this is the only folder read. */
export const CONDUCTOR_SKILLS_DIR = resolve(import.meta.dir, "../../skills");

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/** A SKILL.md is YAML frontmatter (name, description) plus a markdown body. */
export function parseSkill(text: string, path = ""): Skill | null {
  const match = FRONTMATTER.exec(text);
  if (!match) return null;
  const meta: Record<string, string> = {};
  const frontmatter = match[1] ?? "";
  for (const line of frontmatter.split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index > 0) meta[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  if (!meta["name"] || !meta["description"]) return null;
  return { name: meta["name"], description: meta["description"], body: (match[2] ?? "").trim(), path };
}

/** Loads every skills/<name>/SKILL.md under a directory, sorted by name. */
export function loadSkills(dir: string): Skill[] {
  if (!existsSync(dir)) return [];
  const skills: Skill[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name, "SKILL.md");
    if (!existsSync(path)) continue;
    const skill = parseSkill(readFileSync(path, "utf8"), path);
    if (skill) skills.push(skill);
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

const STOP = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "for",
  "to",
  "of",
  "in",
  "on",
  "with",
  "when",
  "use",
  "using",
  "this",
  "that",
  "it",
  "is",
  "are",
  "be",
  "by",
  "from",
  "as",
  "into",
  "not",
  "but",
  "every",
  "each",
  "its",
]);

function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 2 && !STOP.has(word)),
  );
}

export function scoreSkill(skill: Skill, text: string): number {
  const wanted = words(text);
  let score = 0;
  for (const word of words(`${skill.name} ${skill.description}`)) if (wanted.has(word)) score++;
  if (text.toLowerCase().includes(skill.name)) score += 5;
  return score;
}

/**
 * Picks the skills that match the text, strongest first, under a count and a
 * token budget. A skill that does not fit the budget is skipped, not truncated.
 */
export function selectSkills(skills: Skill[], input: { text: string; limit?: number; maxTokens?: number }): Skill[] {
  const limit = input.limit ?? 3;
  const maxTokens = input.maxTokens ?? 800;
  const scored = skills
    .map((skill) => ({ skill, score: scoreSkill(skill, input.text) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  const selectedSkills: Skill[] = [];
  let tokens = 0;
  for (const { skill } of scored) {
    if (selectedSkills.length >= limit) break;
    const cost = estimateTokens(skill.body);
    if (tokens + cost > maxTokens) continue;
    selectedSkills.push(skill);
    tokens += cost;
  }
  return selectedSkills;
}

export function renderSkills(skills: Skill[]): string {
  if (skills.length === 0) return "";
  return skills.map((skill) => `### Skill: ${skill.name}\n${skill.body}`).join("\n\n");
}
