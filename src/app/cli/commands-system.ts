import { resolve } from "node:path";
import { type CliContext, doctor, type parseArgs, print, resolveHttpToken } from "#src/app/cli/setup.ts";
import { importConfig } from "#src/app/config-source.ts";
import { Daemon } from "#src/app/daemon.ts";
import { startHttpServer } from "#src/app/http.ts";
import { serveMcpStdio } from "#src/app/mcp.ts";
import { listEvents } from "#src/capabilities/events/index.ts";
import { FACT_SCOPE_LIST, listFacts, publishFact } from "#src/capabilities/facts/index.ts";
import { writeRoleModels } from "#src/capabilities/models/index.ts";
import { audit } from "#src/engine/domain.ts";

import { ConductorError, flag, isOneOf } from "#src/shared/core.ts";
import { HttpMetricsExporter } from "#src/telemetry/metrics.ts";

export async function handleSystemCommand(
  ctx: CliContext,
  parsed: ReturnType<typeof parseArgs>,
  command: string,
  sub: string | undefined,
): Promise<number | null> {
  const { conductor } = ctx;
  switch (command) {
    case "fact": {
      const scope = isOneOf(parsed.flags["scope"], FACT_SCOPE_LIST) ? parsed.flags["scope"] : undefined;
      if (sub === "publish") {
        try {
          print(
            publishFact(ctx.db, {
              author: flag(parsed.flags, "author") ?? "cli",
              scope: scope ?? "global",
              subject: flag(parsed.flags, "subject") ?? "",
              claim: flag(parsed.flags, "claim") ?? flag(parsed.flags, "subject") ?? "",
              version: parsed.flags["version"] === undefined ? undefined : Number(parsed.flags["version"]),
              confidence: parsed.flags["confidence"] === undefined ? undefined : Number(parsed.flags["confidence"]),
              now: conductor.now,
            }),
            ctx.out,
          );
          return 0;
        } catch (error) {
          ctx.err(error instanceof Error ? error.message : String(error));
          return 1;
        }
      }
      if (sub === "list") {
        print(
          listFacts(ctx.db, {
            scope,
            subject: flag(parsed.flags, "subject"),
          }),
          ctx.out,
        );
        return 0;
      }
      ctx.err("fact publish|list");
      return 1;
    }
    case "compaction-stats":
      print(conductor.compactionStats(parsed.flags["days"] ? Number(parsed.flags["days"]) : undefined), ctx.out);
      return 0;
    case "config": {
      // Owner-only: Conductor's config lives in its state folder, never in the project.
      const configPath = conductor.configPath;
      if (!configPath) throw new ConductorError("invalid_input", "this Conductor has no config file");
      if (sub === "import") {
        const sourcePath = parsed.positionalArgs[2];
        if (!sourcePath) throw new ConductorError("invalid_input", "usage: conductor config import <file>");
        const outcome = importConfig(resolve(sourcePath), configPath);
        audit(conductor.db, conductor.now, "owner", "config.imported", "config", configPath, undefined, {
          source: resolve(sourcePath),
          sha256: outcome.sha256,
        });
        print(
          { imported: resolve(sourcePath), configPath, sha256: outcome.sha256, takesEffect: "next start" },
          ctx.out,
        );
        return 0;
      }
      if (sub === "path" || sub === undefined) {
        print({ configPath }, ctx.out);
        return 0;
      }
      throw new ConductorError("invalid_input", "usage: conductor config [path | import <file>]");
    }
    case "models": {
      if (sub === "set") {
        const role = parsed.positionalArgs[2];
        const models = parsed.positionalArgs.slice(3);
        if (!isOneOf(role, ["plan", "execute", "review"]) || models.length === 0) {
          throw new ConductorError("invalid_input", "usage: conductor models set <plan|execute|review> <model...>");
        }
        const configPath = conductor.configPath;
        if (!configPath) throw new ConductorError("invalid_input", "this Conductor has no config file to save to");
        writeRoleModels(configPath, role, models);
        conductor.setRoleModels(role, models);
        print({ updated: { [role]: models }, configPath }, ctx.out);
        return 0;
      }
      print(conductor.modelCatalog(), ctx.out);
      return 0;
    }
    case "search":
      print(
        conductor.search(parsed.positionalArgs.slice(1).join(" "), {
          kind: flag(parsed.flags, "kind"),
          limit: parsed.flags["limit"] ? Number(parsed.flags["limit"]) : undefined,
        }),
        ctx.out,
      );
      return 0;
    case "events":
      print(listEvents(conductor.db, Number(parsed.flags["limit"] ?? 50)), ctx.out);
      return 0;
    case "tick":
      print(await conductor.tick(), ctx.out);
      return 0;
    case "stop":
      conductor.stop(String(parsed.flags["reason"] ?? "cli stop"), "cli");
      print({ stopped: true }, ctx.out);
      return 0;
    case "resume":
      conductor.resume("cli");
      print({ resumed: true }, ctx.out);
      return 0;
    case "selfcheck": {
      const { selfCheck } = await import("#src/telemetry/selfcheck.ts");
      const outcomes = selfCheck(conductor, { fix: parsed.flags["dry-run"] !== true });
      print(outcomes, ctx.out);
      return outcomes.some((r) => r.status === "blocked") ? 1 : 0;
    }
    case "doctor":
      print(await doctor(ctx), ctx.out);
      return 0;
    case "mcp":
      await serveMcpStdio(conductor);
      return 0;
    case "daemon": {
      const { acquireDaemonLock } = await import("#src/telemetry/selfcheck.ts");
      const lock = acquireDaemonLock(conductor.workspaceRoot);
      const token = resolveHttpToken(conductor.workspaceRoot, ctx.config);
      const server = startHttpServer(conductor, {
        token,
        port: ctx.config.http.port,
        maxBodyBytes: ctx.config.limits.maxBodyBytes,
        webhookFreshnessSeconds: ctx.config.limits.webhookFreshnessSeconds,
      });
      const exporter =
        ctx.metrics && ctx.config.metrics.endpoint
          ? new HttpMetricsExporter(ctx.metrics, {
              endpoint: ctx.config.metrics.endpoint,
              apiKey: ctx.config.metrics.apiKey,
            })
          : undefined;
      const daemon = new Daemon(conductor, ctx.config.daemon.tickMs, exporter, ctx.config.metrics.flushMs);
      await daemon.start();
      ctx.out(`conductord listening on http://127.0.0.1:${server.port}`);
      await new Promise<void>((resolve) => {
        const shutdown = async () => {
          await daemon.stop();
          void server.stop();
          lock.release();
          resolve();
        };
        process.once("SIGINT", () => void shutdown());
        process.once("SIGTERM", () => void shutdown());
      });
      return 0;
    }
  }
  return null;
}
