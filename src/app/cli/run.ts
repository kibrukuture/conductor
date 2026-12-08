import { readFileSync } from "node:fs";
import { lintStepAcceptance } from "#src/agent/acceptance.ts";
import { createDraftPlan, parsePlanProposal } from "#src/agent/planner.ts";
import { instantiateTemplate } from "#src/agent/templates.ts";
import {
  buildConductor,
  type CliContext,
  defaultConfigPath,
  doctor,
  findSessionId,
  parseArgs,
  print,
  resolveHttpToken,
} from "#src/app/cli/setup.ts";
import { Daemon } from "#src/app/daemon.ts";
import { startHttpServer } from "#src/app/http.ts";
import { serveMcpStdio } from "#src/app/mcp.ts";
import { McpHttpClient } from "#src/app/mcp-http.ts";
import { listApprovals } from "#src/capabilities/approvals/index.ts";
import { listEvents } from "#src/capabilities/events/index.ts";
import { writeRoleModels } from "#src/capabilities/models/index.ts";
import { getPlan, getPlanSteps, listPlans } from "#src/capabilities/plans/index.ts";
import { getSession, listSessions, upsertSession } from "#src/capabilities/sessions/index.ts";
import { blockStep, completeStepManually, listBudgets, listTasks } from "#src/engine/domain.ts";
import { OAuthClient } from "#src/runtime/oauth.ts";
import { loadConfig } from "#src/shared/config.ts";
import { ConductorError, flag, isOneOf, mustExist, parseJson, row as rowOf } from "#src/shared/core.ts";
import { parseEvalCases, runClassifierEval, runProposalEval, scoreOutcomes } from "#src/telemetry/eval.ts";
import { HttpMetricsExporter } from "#src/telemetry/metrics.ts";

const PLAN_STATUSES = ["draft", "awaiting_approval", "active", "paused", "blocked", "done", "cancelled"] as const;
const APPROVAL_STATUSES = ["pending", "approved", "denied", "expired", "cancelled"] as const;

export async function runCli(argv: string[], context?: Partial<CliContext>): Promise<number> {
  const parsed = parseArgs(argv);
  const command = parsed.positional[0];
  const sub = parsed.positional[1];
  if (!command || command === "help") {
    (context?.out ?? ((t) => process.stdout.write(`${t}\n`)))(
      [
        "conductor daemon | status | sessions | attach <session> | detach <session>",
        "conductor classify <request>",
        "conductor plan create|propose|show|approve|cancel|pause|resume",
        "conductor step next|done|block|start",
        "conductor task list|create",
        "conductor approvals | approve <id> | deny <id>",
        "conductor why <step> [--plan <id>] | budget [set --scope day --attempts N --reason <text> [--approval-token T]]",
        "conductor models [set <role> <model...>] | search <query> | compaction-stats [--days N] | stop | resume | tick | selfcheck [--dry-run] | doctor | mcp",
        "conductor campaign start --session <id> --goal <text> [--max-plans N] [--hours H] | status | stop <id>",
        "conductor t3 login|tools|status --url <mcp url>",
      ].join("\n"),
    );
    return 0;
  }
  // Eval runs case files against the classifier or the planner. No database.
  if (command === "eval") {
    const file = parsed.flags.file;
    if (!file) throw new ConductorError("invalid_input", "pass --file <cases.json>");
    const cases = parseEvalCases(JSON.parse(readFileSync(String(file), "utf8")));
    const outcomes = parsed.flags.kind === "proposal" ? runProposalEval(cases) : runClassifierEval(cases);
    const out = context?.out ?? ((text: string) => process.stdout.write(`${text}\n`));
    for (const outcome of outcomes) {
      const detail = outcome.reasons.length ? ` (${outcome.reasons.join("; ")})` : "";
      out(`${outcome.passed ? "PASS" : "FAIL"} ${outcome.name} ${JSON.stringify(outcome.actual)}${detail}`);
    }
    out(`score: ${scoreOutcomes(outcomes)}`);
    return outcomes.every((outcome) => outcome.passed) ? 0 : 1;
  }

  // T3 auth commands talk to the MCP endpoint only. They deliberately skip the
  // database and runtime so they work from any directory.
  if (command === "t3" && (sub === "login" || sub === "status" || sub === "tools")) {
    const url = String(
      parsed.flags.url ?? loadConfig(defaultConfigPath(flag(parsed.flags, "config"))).runtime.t3code?.mcpUrl ?? "",
    );
    if (!url) throw new ConductorError("invalid_input", "pass --url <mcp url>");
    const out = context?.out ?? ((t: string) => process.stdout.write(`${t}\n`));
    const oauth = new OAuthClient(url);
    if (sub === "login") {
      await oauth.login();
      print({ loggedIn: url }, out);
    } else if (sub === "status") {
      const stored = oauth.load();
      print({ url, registered: !!stored?.registration, hasToken: !!stored?.token }, out);
    } else {
      print(await new McpHttpClient({ url, oauth }).listTools(), out);
    }
    return 0;
  }
  const ctx: CliContext = context?.conductor
    ? {
        conductor: context.conductor,
        config: context.config ?? loadConfig(),
        db: context.db ?? context.conductor.db,
        registry: context.registry,
        metrics: context.metrics,
        out: context.out ?? ((text) => process.stdout.write(`${text}\n`)),
        err: context.err ?? ((text) => process.stderr.write(`${text}\n`)),
      }
    : buildConductor({
        configPath: flag(parsed.flags, "config"),
        dbPath: flag(parsed.flags, "db"),
        database: flag(parsed.flags, "database"),
      });
  const { conductor } = ctx;

  switch (command) {
    case "status":
      print(conductor.status(), ctx.out);
      return 0;
    case "sessions":
      print(listSessions(conductor.db), ctx.out);
      return 0;
    case "classify": {
      const request = parsed.positional.slice(1).join(" ");
      print(conductor.classifyRequest(request), ctx.out);
      return 0;
    }
    case "session": {
      if (sub === "list") {
        print(listSessions(conductor.db), ctx.out);
        return 0;
      }
      if (sub === "create") {
        const runtimeId = String(parsed.flags.runtime ?? conductor.runtime.id);
        const runtimeSessionId = String(parsed.flags["runtime-session"] ?? parsed.positional[2] ?? "");
        if (!runtimeSessionId) throw new ConductorError("invalid_input", "pass --runtime-session <id>");
        const workspace = rowOf<{
          id: string;
        }>(ctx.db.query("SELECT id FROM workspaces WHERE root_path = ?").get(conductor.workspaceRoot));
        if (!workspace) throw new ConductorError("not_found", "workspace is not registered");
        const session = upsertSession(ctx.db, {
          workspaceId: workspace.id,
          runtime: runtimeId,
          runtimeSessionId,
          now: conductor.clock.now(),
        });
        if (parsed.flags.attach) conductor.attachSession(session.id, "cli");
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
    case "plan": {
      if (sub === "create") {
        const steps = parsed.flags["steps-file"]
          ? parseJson(readFileSync(String(parsed.flags["steps-file"]), "utf8"), [])
          : parseJson(String(parsed.flags.steps ?? "[]"), []);
        const finalCheck = parsed.flags["final-check-file"]
          ? parseJson(readFileSync(String(parsed.flags["final-check-file"]), "utf8"), [])
          : undefined;
        const plan = conductor.createPlan({
          sessionId: findSessionId(conductor, String(parsed.flags.session)),
          title: String(parsed.flags.title ?? "Untitled plan"),
          goal: String(parsed.flags.goal ?? ""),
          steps,
          finalCheck,
          requireApproach: parsed.flags["require-approach"] === true,
        });
        print(plan, ctx.out);
        return 0;
      }
      if (sub === "turn") {
        const outcome = await conductor.proposePlan({
          sessionId: findSessionId(conductor, String(parsed.flags.session)),
          goal: String(parsed.flags.goal ?? ""),
        });
        print(outcome, ctx.out);
        return 0;
      }
      if (sub === "new") {
        const template = String(parsed.flags.template ?? "");
        const vars: Record<string, string> = {};
        for (const pair of parsed.repeated.var ?? []) {
          const [key, ...rest] = pair.split("=");
          if (key) vars[key] = rest.join("=");
        }
        const instantiated = instantiateTemplate(template, vars);
        const plan = conductor.createPlan({
          sessionId: findSessionId(conductor, String(parsed.flags.session)),
          title: instantiated.title,
          goal: instantiated.goal,
          steps: instantiated.steps,
          author: "template",
        });
        print(plan, ctx.out);
        return 0;
      }
      if (sub === "lint") {
        const file = parsed.flags.file;
        if (!file) throw new ConductorError("invalid_input", "pass --file <proposal>");
        const proposal = parsePlanProposal(readFileSync(String(file), "utf8"));
        const strong = conductor.config.policy.requireStrongAcceptance;
        const lints = proposal.steps.map((step) => {
          const lint = lintStepAcceptance(
            { description: `${step.key} ${step.title} ${step.description}`, acceptance: step.acceptance },
            { requireNegative: strong },
          );
          return { key: step.key, ok: lint.level === "ok", ...lint };
        });
        print(lints, ctx.out);
        return strong && lints.some((entry) => !entry.ok) ? 1 : 0;
      }
      if (sub === "propose") {
        const file = parsed.flags.file;
        if (!file) throw new ConductorError("invalid_input", "pass --file <proposal>");
        const proposal = parsePlanProposal(readFileSync(String(file), "utf8"));
        print(
          createDraftPlan(
            conductor.db,
            (input) => conductor.createPlan(input),
            findSessionId(conductor, String(parsed.flags.session)),
            proposal,
          ),
          ctx.out,
        );
        return 0;
      }
      if (sub === "show") {
        const plan = getPlan(conductor.db, String(parsed.positional[2]));
        if (!plan) throw new ConductorError("not_found", `plan ${parsed.positional[2]}`);
        print({ plan, steps: getPlanSteps(conductor.db, plan.id) }, ctx.out);
        return 0;
      }
      if (sub === "approve") {
        print(await conductor.approvePlan(String(parsed.positional[2]), "cli", flag(parsed.flags, "reason")), ctx.out);
        return 0;
      }
      if (sub === "cancel") {
        print(conductor.cancelPlan(String(parsed.positional[2]), flag(parsed.flags, "reason")), ctx.out);
        return 0;
      }
      if (sub === "pause") {
        print(conductor.pausePlan(String(parsed.positional[2])), ctx.out);
        return 0;
      }
      if (sub === "resume") {
        print(conductor.resumePlan(String(parsed.positional[2])), ctx.out);
        return 0;
      }
      if (sub === "list") {
        const status = flag(parsed.flags, "status");
        print(listPlans(conductor.db, isOneOf(status, PLAN_STATUSES) ? status : undefined), ctx.out);
        return 0;
      }
      break;
    }
    case "step": {
      if (sub === "next") {
        const plans = parsed.flags.plan ? [getPlan(conductor.db, String(parsed.flags.plan))] : listPlans(conductor.db);
        for (const plan of plans) {
          if (!plan) continue;
          const step = getPlanSteps(conductor.db, plan.id).find(
            (s) => s.status === "ready" || s.status === "repairing",
          );
          if (step) {
            print(step, ctx.out);
            return 0;
          }
        }
        print(null, ctx.out);
        return 0;
      }
      if (sub === "done") {
        print(completeStepManually(conductor.db, String(parsed.positional[2]), conductor.clock.now()), ctx.out);
        return 0;
      }
      if (sub === "block") {
        print(
          blockStep(conductor.db, String(parsed.positional[2]), conductor.clock.now(), flag(parsed.flags, "reason")),
          ctx.out,
        );
        return 0;
      }
      if (sub === "start") {
        print({ started: await conductor.startStep(String(parsed.positional[2])) }, ctx.out);
        return 0;
      }
      break;
    }
    case "task": {
      if (sub === "list") {
        print(listTasks(conductor.db), ctx.out);
        return 0;
      }
      if (sub === "create") {
        const task = conductor.db
          .query(
            `INSERT INTO tasks (id, source, source_id, title, body, url, status, priority, dedupe_key, created_at, updated_at)
             VALUES (?, 'manual', ?, ?, ?, NULL, 'new', 0, ?, ?, ?)`,
          )
          .run(
            crypto.randomUUID(),
            String(parsed.flags.id ?? crypto.randomUUID()),
            String(parsed.flags.title ?? "Manual task"),
            flag(parsed.flags, "body") ?? null,
            `manual:${crypto.randomUUID()}`,
            conductor.clock.now(),
            conductor.clock.now(),
          );
        print({ created: task.changes === 1 }, ctx.out);
        return 0;
      }
      break;
    }
    case "approvals":
      {
        const status = flag(parsed.flags, "status");
        print(listApprovals(conductor.db, isOneOf(status, APPROVAL_STATUSES) ? status : undefined), ctx.out);
      }
      return 0;
    case "approve":
      print(await conductor.decide(String(sub), "approved", "cli", flag(parsed.flags, "reason")), ctx.out);
      return 0;
    case "deny":
      print(await conductor.decide(String(sub), "denied", "cli", flag(parsed.flags, "reason")), ctx.out);
      return 0;
    case "why": {
      const key = String(parsed.positional[1] ?? "");
      if (!key) throw new ConductorError("invalid_input", "pass a step key: conductor why <step>");
      print(await conductor.explainStep(key, parsed.flags.plan ? String(parsed.flags.plan) : undefined), ctx.out);
      return 0;
    }
    case "budget": {
      if (sub !== "set") {
        print(listBudgets(conductor.db), ctx.out);
        return 0;
      }
      const number = (flag: unknown) => (flag === undefined ? undefined : Number(flag));
      const scopeFlag = parsed.flags.scope === undefined ? undefined : String(parsed.flags.scope);
      if (scopeFlag !== undefined && scopeFlag !== "day" && scopeFlag !== "workspace" && scopeFlag !== "plan") {
        throw new ConductorError("invalid_input", "scope must be day, workspace or plan");
      }
      print(
        conductor.setBudget({
          scope: scopeFlag,
          scopeId: parsed.flags["scope-id"] ? String(parsed.flags["scope-id"]) : undefined,
          period: parsed.flags.period ? String(parsed.flags.period) : undefined,
          attempts: number(parsed.flags.attempts),
          tokens: number(parsed.flags.tokens),
          minutes: number(parsed.flags.minutes),
          concurrent: number(parsed.flags.concurrent),
          reason: String(parsed.flags.reason ?? ""),
          approvalToken: parsed.flags["approval-token"] ? String(parsed.flags["approval-token"]) : undefined,
        }),
        ctx.out,
      );
      return 0;
    }
    case "campaign": {
      if (sub === "start") {
        const sessionId = findSessionId(conductor, String(parsed.flags.session));
        const target = mustExist(getSession(conductor.db, sessionId), "row");
        const campaign = conductor.startCampaign({
          workspaceId: target.workspace_id,
          sessionId,
          goal: String(parsed.flags.goal ?? ""),
          maxPlans: Number(parsed.flags["max-plans"] ?? 12),
          durationMs: parsed.flags.hours ? Number(parsed.flags.hours) * 3_600_000 : undefined,
        });
        print(campaign, ctx.out);
        return 0;
      }
      if (sub === "stop") {
        print(conductor.stopCampaign(String(parsed.positional[2] ?? "")), ctx.out);
        return 0;
      }
      const campaignStatus = parsed.positional[2];
      print(
        conductor.listCampaigns(
          isOneOf(campaignStatus, ["active", "paused", "done", "cancelled", "exhausted"]) ? campaignStatus : undefined,
        ),
        ctx.out,
      );
      return 0;
    }
    case "compaction-stats":
      print(conductor.compactionStats(parsed.flags.days ? Number(parsed.flags.days) : undefined), ctx.out);
      return 0;
    case "models": {
      if (sub === "set") {
        const role = parsed.positional[2];
        const models = parsed.positional.slice(3);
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
        conductor.search(parsed.positional.slice(1).join(" "), {
          kind: flag(parsed.flags, "kind"),
          limit: parsed.flags.limit ? Number(parsed.flags.limit) : undefined,
        }),
        ctx.out,
      );
      return 0;
    case "events":
      print(listEvents(conductor.db, Number(parsed.flags.limit ?? 50)), ctx.out);
      return 0;
    case "tick":
      print(await conductor.tick(), ctx.out);
      return 0;
    case "stop":
      conductor.stop(String(parsed.flags.reason ?? "cli stop"), "cli");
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
    default:
      break;
  }
  ctx.err(`unknown command: ${parsed.positional.join(" ")}`);
  return 2;
}

export async function main(argv: string[]): Promise<void> {
  const code = await runCli(argv);
  if (code !== 0) process.exitCode = code;
}
