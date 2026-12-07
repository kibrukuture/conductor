import type { RuntimeAdapter } from "#src/runtime/runtime/types.ts";
import { ConductorError } from "#src/shared/core.ts";

/** The adapter used when no runtime is configured: every send fails loudly. */
export function missingRuntime(): RuntimeAdapter {
  return {
    id: "none",
    async listSessions() {
      return [];
    },
    async getSession() {
      throw new ConductorError("not_found", "no runtime configured");
    },
    async sendPrompt() {
      throw new ConductorError("internal", "no runtime configured");
    },
    async interrupt() {},
    async replyPermission() {},
    async *subscribeEvents() {},
    capabilities() {
      return { approvals: false, questions: false, mcp: false, worktrees: false, streaming: false };
    },
  };
}
