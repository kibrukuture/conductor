import { type CliContext, findSessionId, type parseArgs, print } from "#src/app/cli/setup.ts";

import { getSession, listSessions, upsertSession } from "#src/capabilities/sessions/index.ts";

import { ConductorError, row as rowOf } from "#src/shared/core.ts";
import { checkedRow, idRowSchema } from "#src/shared/schema.ts";

export function handleSessionCommand(
  ctx: CliContext,
  parsed: ReturnType<typeof parseArgs>,
  command: string,
  sub: string | undefined,
): number | null {
  const { conductor } = ctx;
  switch (command) {
    case "status":
      print(conductor.status(), ctx.out);
      return 0;
    case "sessions":
      print(listSessions(conductor.db), ctx.out);
      return 0;
    case "classify": {
      const request = parsed.positionalArgs.slice(1).join(" ");
      print(conductor.classifyRequest(request), ctx.out);
      return 0;
    }
    case "session": {
      if (sub === "list") {
        print(listSessions(conductor.db), ctx.out);
        return 0;
      }
      if (sub === "create") {
        const runtimeId = String(parsed.flags["runtime"] ?? conductor.runtime.id);
        const runtimeSessionId = String(parsed.flags["runtime-session"] ?? parsed.positionalArgs[2] ?? "");
        if (!runtimeSessionId) throw new ConductorError("invalid_input", "pass --runtime-session <id>");
        const workspace = checkedRow(
          idRowSchema,
          ctx.db.query("SELECT id FROM workspaces WHERE root_path = ?").get(conductor.workspaceRoot),
        );
        if (!workspace) throw new ConductorError("not_found", "workspace is not registered");
        const session = upsertSession(ctx.db, {
          workspaceId: workspace.id,
          runtime: runtimeId,
          runtimeSessionId,
          now: conductor.clock.now(),
        });
        if (parsed.flags["attach"]) conductor.attachSession(session.id, "cli");
        print(getSession(ctx.db, session.id), ctx.out);
        return 0;
      }
      break;
    }
    case "attach":
      conductor.attachSession(findSessionId(conductor, String(sub)), "cli");
      print({ attached: sub }, ctx.out);
      return 0;
    case "detach":
      conductor.detachSession(findSessionId(conductor, String(sub)), "cli");
      print({ detached: sub }, ctx.out);
      return 0;
  }
  return null;
}
