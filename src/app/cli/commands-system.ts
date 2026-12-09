import {
  type CliContext,
  defaultConfigPath,
  doctor,
  findSessionId,
  type parseArgs,
  print,
  resolveHttpToken,
} from "#src/app/cli/setup.ts";
import { Daemon } from "#src/app/daemon.ts";
import { startHttpServer } from "#src/app/http.ts";
import { serveMcpStdio } from "#src/app/mcp.ts";
import { getCampaign } from "#src/capabilities/campaigns/index.ts";
import { listEvents } from "#src/capabilities/events/index.ts";
import { FACT_SCOPE_LIST, listFacts, publishFact } from "#src/capabilities/facts/index.ts";
import { writeRoleModels } from "#src/capabilities/models/index.ts";
import {
  admitPlan,
  createManifest,
  frontierInput,
  listActiveClaims,
  listEdges,
  parseManifest,
  readyDrafts,
} from "#src/capabilities/plans/index.ts";

import { getSession } from "#src/capabilities/sessions/index.ts";

import { graphStatus } from "#src/engine/graph-status.ts";
import {
  ConductorError,
  flag,
  isOneOf,
  mustExist,
  parseJson,
  row as rowOf,
  rows as rowsOf,
  ulid,
} from "#src/shared/core.ts";
import { HttpMetricsExporter } from "#src/telemetry/metrics.ts";

export async function handleSystemCommand(
  ctx: CliContext,
  parsed: ReturnType<typeof parseArgs>,
  command: string,
  sub: string | undefined,
): Promise<number | null> {
  const { conductor } = ctx;
  switch (command) {
    case "campaign": {
      if (sub === "graph") {
        const action = parsed.positionalArgs[2];
        const campaignId = flag(parsed.flags, "campaign");
        if (action === "create") {
          const manifestPath = flag(parsed.flags, "manifest");
          if (!manifestPath) {
            ctx.err("campaign graph create requires --manifest <path>");
            return 1;
          }
          const manifestFile = Bun.file(manifestPath);
          if (!(await manifestFile.exists())) {
            ctx.err(`manifest not found: ${manifestPath}`);
            return 1;
          }
          const parsedManifest = parseManifest(await manifestFile.json());
          if (!parsedManifest.ok) {
            ctx.err(JSON.stringify(parsedManifest.problems));
            return 1;
          }
          const campaign = campaignId ? getCampaign(ctx.db, campaignId) : conductor.listCampaigns("active")[0];
          if (!campaign) {
            ctx.err("no active campaign; pass --campaign <id>");
            return 1;
          }
          print(
            createManifest(conductor, {
              campaignId: campaign.id,
              sessionId: campaign.session_id,
              manifest: parsedManifest.manifest,
            }),
            ctx.out,
          );
          return 0;
        }
        if (action === "admit") {
          const campaign = campaignId ? getCampaign(ctx.db, campaignId) : conductor.listCampaigns("active")[0];
          if (!campaign) {
            ctx.err("no active campaign; pass --campaign <id>");
            return 1;
          }
          const key = flag(parsed.flags, "plan");
          if (!key) {
            ctx.err("campaign graph admit requires --plan <id|key>");
            return 1;
          }
          const plan = rowOf<{ id: string; surfaces_json: string }>(
            ctx.db
              .query("SELECT id, surfaces_json FROM plans WHERE campaign_id = ? AND (id = ? OR contract_key = ?)")
              .get(campaign.id, key, key),
          );
          if (!plan) {
            ctx.err(`plan not found: ${key}`);
            return 1;
          }
          const claims = parseJson<string[]>(plan.surfaces_json, []).map((surface) => ({
            surface,
            kind: "path" as const,
          }));
          try {
            const admittedPlan = await admitPlan(conductor, {
              campaignId: campaign.id,
              planId: plan.id,
              waveId: `cli-${ulid(conductor.now)}`,
              claims,
              now: conductor.now,
            });
            print(
              {
                planId: admittedPlan.plan.id,
                status: admittedPlan.plan.status,
                reserved: admittedPlan.reservation.reserved.length,
              },
              ctx.out,
            );
            return 0;
          } catch (error) {
            if (error instanceof ConductorError) {
              ctx.err(error.message);
              return 1;
            }
            throw error;
          }
        }
        if (action === "list" || action === "status" || action === undefined) {
          const campaign = campaignId ? getCampaign(ctx.db, campaignId) : conductor.listCampaigns("active")[0];
          if (!campaign) {
            ctx.err("no active campaign; pass --campaign <id>");
            return 1;
          }
          const plans = rowsOf<{ id: string; title: string; status: string }>(
            ctx.db
              .query("SELECT id, title, status FROM plans WHERE campaign_id = ? ORDER BY created_at ASC, id ASC")
              .all(campaign.id),
          );
          print(
            {
              campaignId: campaign.id,
              dag: { plans, edges: listEdges(ctx.db, campaign.id) },
              frontier: readyDrafts(frontierInput(ctx.db, campaign.id)).map((draft) => draft.planId),
              claims: listActiveClaims(ctx.db, campaign.id).map((claim) => ({
                planId: claim.planId,
                surface: claim.surface,
              })),
              status: graphStatus(ctx.db, campaign.workspace_id, conductor.config.seats),
            },
            ctx.out,
          );
          return 0;
        }
        ctx.err(`unknown campaign graph action: ${action ?? ""}`);
        return 1;
      }
      if (sub === "start") {
        const sessionId = findSessionId(conductor, String(parsed.flags["session"]));
        const target = mustExist(getSession(conductor.db, sessionId), "row");
        const campaign = conductor.startCampaign({
          workspaceId: target.workspace_id,
          sessionId,
          goal: String(parsed.flags["goal"] ?? ""),
          maxPlans: Number(parsed.flags["max-plans"] ?? 12),
          durationMs: parsed.flags["hours"] ? Number(parsed.flags["hours"]) * 3_600_000 : undefined,
        });
        print(campaign, ctx.out);
        return 0;
      }
      if (sub === "stop") {
        print(conductor.stopCampaign(String(parsed.positionalArgs[2] ?? "")), ctx.out);
        return 0;
      }
      const campaignStatus = parsed.positionalArgs[2];
      print(
        conductor.listCampaigns(
          isOneOf(campaignStatus, ["active", "paused", "done", "cancelled", "exhausted"]) ? campaignStatus : undefined,
        ),
        ctx.out,
      );
      return 0;
    }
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
    case "models": {
      if (sub === "set") {
        const role = parsed.positionalArgs[2];
        const models = parsed.positionalArgs.slice(3);
        if (!isOneOf(role, ["plan", "execute", "review"]) || models.length === 0) {
          throw new ConductorError("invalid_input", "usage: conductor models set <plan|execute|review> <model...>");
        }
        const configPath = defaultConfigPath(flag(parsed.flags, "config"));
        if (!configPath) throw new ConductorError("invalid_input", "no conductor.json in this directory");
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
