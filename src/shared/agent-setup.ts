/**
 * Files and folders whose purpose is to tell an agent what to do. Nothing in a
 * project decides anything for Conductor, and an agent that opens one of these
 * obeys it, so they stay closed. Packages keep theirs: installing copies them.
 */
export const AGENT_SETUP_FILES: readonly string[] = [
  "agents.md",
  "agents.override.md",
  "agent.md",
  "claude.md",
  "claude.local.md",
  "gemini.md",
  "qwen.md",
  "warp.md",
  "conventions.md",
  "skill.md",
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
  ".roorules",
  "copilot-instructions.md",
];
export const AGENT_SETUP_DIRS: readonly string[] = [
  ".agents",
  ".claude",
  ".clinerules",
  ".codex",
  ".cursor",
  ".gemini",
  ".kiro",
  ".opencode",
  ".roo",
  ".windsurf",
];

/**
 * Whether a file lies in a folder that sets up some agent. It is no part of the
 * program, and no agent may open it, so none can be asked to clean it up.
 */
export function isAgentSetup(path: string): boolean {
  return path
    .toLowerCase()
    .split("/")
    .slice(0, -1)
    .some((name) => AGENT_SETUP_DIRS.includes(name));
}
