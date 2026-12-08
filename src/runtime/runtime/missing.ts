import type { RuntimeAdapter } from "#src/runtime/runtime/types.ts";
import { ConductorError } from "#src/shared/core.ts";

/** The adapter used when no runtime is configured: every send fails loudly. */
export function missingRuntime(): RuntimeAdapter {
  return {
    id: "none",
    listSessions() {
      return Promise.resolve([]);
    },
    async getSession() {
      await Promise.resolve();
      throw new ConductorError("not_found", "no runtime configured");
    },
    async sendPrompt() {
      await Promise.resolve();
      throw new ConductorError("internal", "no runtime configured");
    },
    interrupt() {
      return Promise.resolve();
    },
    replyPermission() {
      return Promise.resolve();
    },
    async *subscribeEvents() {
      await Promise.resolve();
      yield* [];
    },
    capabilities() {
      return { approvals: false, questions: false, mcp: false, worktrees: false, streaming: false };
    },
  };
}
