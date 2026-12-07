import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { lintAcceptance } from "../acceptance";
import { listApprovals } from "../capabilities/approvals";
import { listEvents } from "../capabilities/events";
import { createModelCatalog, writeRoleModels } from "../capabilities/models";
import { getPlan, getPlanSteps, listPlans, type PlanStatus } from "../capabilities/plans";
import { getSession, listSessions, upsertSession } from "../capabilities/sessions";
import { type ApprovalStatus, blockStep, completeStepManually, listBudgets, listTasks } from "../domain";
import { parseEvalCases, runClassifierEval, runProposalEval, scoreResults } from "../eval";
import { createIntegration, type Integration } from "../integrations";
import { HttpMetricsExporter, InMemoryMetrics } from "../metrics";
import { createNotifiers } from "../notify";
import { OAuthClient } from "../oauth";
import { createDraftPlan, parsePlanProposal } from "../planner";
import { openRegistry, type Registry } from "../registry";
import { GenericHttpAdapter, OpenCodeAdapter, type RuntimeAdapter, T3CodeAdapter } from "../runtime";
import { type Conductor, jsonLogger } from "../service";
import { type ConductorConfig, loadConfig } from "../shared/config";
import { ConductorError, parseJson } from "../shared/core";
import type { Database } from "../shared/db";
import { createRotatingLogger } from "../shared/logging";
import { createSoundPlayer } from "../sound";
import { T3CliAdapter } from "../t3-cli";
import { instantiateTemplate } from "../templates";
import { Daemon } from "./daemon";
import { startHttpServer } from "./http";
import { serveMcpStdio } from "./mcp";
import { McpHttpClient } from "./mcp-http";

export interface CliContext {
  conductor: Conductor;
  config: ConductorConfig;
  db: Database;
  registry?: Registry;
  metrics?: InMemoryMetrics;
  out: (text: string) => void;
  err: (text: string) => void;
}

interface Parsed {
  positional: string[];
  flags: Record<string, string | boolean>;
  /** Repeated flags, in order (for example --var a=1 --var b=2). */
  repeated: Record<string, string[]>;
}

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const repeated: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        // A repeated flag (for example --var) accumulates instead of overwriting.
        repeated[key] = [...(repeated[key] ?? []), next];
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags, repeated };
}

export function createRuntime(config: ConductorConfig): RuntimeAdapter {
  switch (config.runtime.id) {
    case "opencode":
      return new OpenCodeAdapter({
        baseUrl: config.runtime.baseUrl ?? "http://127.0.0.1:49374",
        token: config.runtime.token ?? "",
      });
    case "generic-http":
      return new GenericHttpAdapter({
        baseUrl: config.runtime.baseUrl ?? "http://127.0.0.1:8080",
        token: config.runtime.token,
      });
    case "t3code": {
      if (config.runtime.t3code?.mcpUrl) {
        return new T3CodeAdapter(new McpHttpClient({ url: config.runtime.t3code.mcpUrl }), {
          projectId: config.runtime.t3code.projectId,
          runtimeMode: config.runtime.t3code.runtimeMode,
          modelSelection:
            config.runtime.t3code.provider && config.runtime.t3code.model
              ? { provider: config.runtime.t3code.provider, model: config.runtime.t3code.model }
              : undefined,
        });
      }
      return new T3CliAdapter({
        projectPath: config.runtime.t3code?.projectPath ?? config.workspaceRoot ?? process.cwd(),
        bin: config.runtime.t3code?.bin,
        baseDir: config.runtime.t3code?.baseDir,
        provider: config.runtime.t3code?.provider,
        model: config.runtime.t3code?.model,
      });
    }
    default:
      throw new ConductorError("invalid_input", `unknown runtime ${config.runtime.id}`);
  }
}

export function createIntegrations(config: ConductorConfig): Integration[] {
  const integrations: Integration[] = [];
  for (const [id, entry] of Object.entries(config.integrations)) {
    if (!entry.enabled) continue;
    try {
      integrations.push(createIntegration(id, entry.options ?? {}));
    } catch (error) {
      console.error(JSON.stringify({ level: "warn", msg: `integration ${id} disabled`, error: String(error) }));
    }
  }
  return integrations;
}

export function resolveHttpToken(workspaceRoot: string, config: ConductorConfig): string {
  if (config.http.token) return config.http.token;
  const path = join(workspaceRoot, ".conductor", "token");
  if (existsSync(path)) return readFileSync(path, "utf8").trim();
  mkdirSync(dirname(path), { recursive: true });
  const token = crypto.randomUUID().replace(/-/g, "");
  writeFileSync(path, token, { mode: 0o600 });
  return token;
}

/** Use ./conductor.json when present, so the CLI picks up workspace settings by default. */
export function defaultConfigPath(explicit?: string): string | undefined {
  if (explicit) return explicit;
  const local = join(process.cwd(), "conductor.json");
  return existsSync(local) ? local : undefined;
}

export function buildConductor(
  options: { configPath?: string; dbPath?: string; ownerId?: string; database?: string } = {},
): CliContext {
  const configPath = defaultConfigPath(options.configPath);
  const config = loadConfig(configPath, process.env);
  const workspaceRoot = config.workspaceRoot ?? process.cwd();
  const runtime = createRuntime(config);
  const metrics = config.metrics.enabled ? new InMemoryMetrics() : undefined;
  const registry = openRegistry(options.dbPath ? { ...config, databasePath: options.dbPath } : config, {
    runtime,
    workspaceRoot,
    ownerId: options.ownerId,
    metrics,
    configPath,
    modelCatalog: createModelCatalog(config),
    logger: config.logging.file
      ? createRotatingLogger(config.logging.file, { maxBytes: config.logging.maxBytes, keep: config.logging.keep })
      : jsonLogger(config.logging.level),
    sound: createSoundPlayer(config.notifications.sound),
    integrations: createIntegrations(config),
    notifiers: createNotifiers(
      {
        channels: config.approvals.channels,
        httpUrl: config.approvals.httpUrl,
        httpToken: config.approvals.httpToken,
        t3ThreadId: config.approvals.t3ThreadId,
      },
      {
        mcpClient:
          config.runtime.id === "t3code" && config.runtime.t3code?.mcpUrl
            ? new McpHttpClient({ url: config.runtime.t3code.mcpUrl })
            : undefined,
      },
    ),
  });
  const conductor = registry.get(options.database);
  const db = conductor.db;
  const existing = db.query("SELECT id FROM workspaces WHERE root_path = ?").get(workspaceRoot) as {
    id: string;
  } | null;
  if (!existing) {
    conductor.registerWorkspace({ name: workspaceRoot.split("/").pop() ?? "workspace", rootPath: workspaceRoot });
  }
  return {
    conductor,
    config,
    db,
    registry,
    metrics,
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
  };
}

function findSessionId(conductor: Conductor, value: string): string {
  const byId = getSession(conductor.db, value);
  if (byId) return byId.id;
  const byRuntime = conductor.db.query("SELECT id FROM sessions WHERE runtime_session_id = ?").get(value) as {
    id: string;
  } | null;
  if (byRuntime) return byRuntime.id;
  throw new ConductorError("not_found", `session ${value}`);
}

async function doctor(ctx: CliContext): Promise<Record<string, unknown>> {
  const checks: Record<string, unknown>[] = [];
  const integrity = ctx.db.query("PRAGMA integrity_check").get() as { integrity_check: string };
  checks.push({
    check: "database_integrity",
    ok: integrity.integrity_check === "ok",
    detail: integrity.integrity_check,
  });
  const migrations = ctx.db.query("SELECT version, name FROM schema_migrations ORDER BY version").all();
  checks.push({ check: "migrations", ok: true, detail: migrations });
  const leases = ctx.db
    .query("SELECT COUNT(*) AS n FROM leases WHERE released_at IS NULL AND expires_at <= ?")
    .get(ctx.conductor.clock.now()) as { n: number };
  checks.push({ check: "expired_leases", ok: leases.n === 0, detail: `${leases.n} expired but unreleased` });
  checks.push({ check: "runtime", ok: true, detail: ctx.conductor.runtime.capabilities() });
  for (const integration of ctx.conductor.integrations) {
    const health = await integration.healthCheck();
    checks.push({ check: `integration:${integration.id}`, ok: health.ok, detail: health.detail ?? "ok" });
  }
  try {
    const stats = statfsSync(ctx.conductor.workspaceRoot);
    const freeBytes = stats.bavail * stats.bsize;
    checks.push({
      check: "disk",
      ok: freeBytes > 100 * 1024 * 1024,
      detail: `${Math.round(freeBytes / 1024 / 1024)} MiB free`,
    });
  } catch (error) {
    checks.push({ check: "disk", ok: false, detail: String(error) });
  }
  checks.push({ check: "kill_switch", ok: true, detail: ctx.conductor.isKilled() ? "engaged" : "clear" });
  return { ok: checks.every((c) => c.ok !== false), checks };
}

function print(value: unknown, out: (text: string) => void): void {
  out(JSON.stringify(value, null, 2));
}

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
        "conductor budget | models [set <role> <model...>] | search <query> | compaction-stats [--days N] | stop | resume | tick | selfcheck [--dry-run] | doctor | mcp",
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
    const results = parsed.flags.kind === "proposal" ? runProposalEval(cases) : runClassifierEval(cases);
    const out = context?.out ?? ((text: string) => process.stdout.write(`${text}\n`));
    for (const result of results) {
      const detail = result.reasons.length ? ` (${result.reasons.join("; ")})` : "";
      out(`${result.passed ? "PASS" : "FAIL"} ${result.name} ${JSON.stringify(result.actual)}${detail}`);
    }
    out(`score: ${scoreResults(results)}`);
    return results.every((result) => result.passed) ? 0 : 1;
  }

  // T3 auth commands talk to the MCP endpoint only. They deliberately skip the
  // database and runtime so they work from any directory.
  if (command === "t3" && (sub === "login" || sub === "status" || sub === "tools")) {
    const url = String(
      parsed.flags.url ??
        loadConfig(defaultConfigPath(parsed.flags.config as string | undefined)).runtime.t3code?.mcpUrl ??
        "",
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
    ? (context as CliContext)
    : buildConductor({
        configPath: parsed.flags.config as string | undefined,
        dbPath: parsed.flags.db as string | undefined,
        database: parsed.flags.database as string | undefined,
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
        const workspace = ctx.db
          .query("SELECT id FROM workspaces WHERE root_path = ?")
          .get(conductor.workspaceRoot) as {
          id: string;
        } | null;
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
        const result = await conductor.proposePlan({
          sessionId: findSessionId(conductor, String(parsed.flags.session)),
          goal: String(parsed.flags.goal ?? ""),
        });
        print(result, ctx.out);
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
        print(
          proposal.steps.map((step) => ({ key: step.key, ...lintAcceptance(step.acceptance as never) })),
          ctx.out,
        );
        return 0;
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
        print(
          await conductor.approvePlan(String(parsed.positional[2]), "cli", parsed.flags.reason as string | undefined),
          ctx.out,
        );
        return 0;
      }
      if (sub === "cancel") {
        print(conductor.cancelPlan(String(parsed.positional[2]), parsed.flags.reason as string | undefined), ctx.out);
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
        print(listPlans(conductor.db, parsed.flags.status as PlanStatus | undefined), ctx.out);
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
          blockStep(
            conductor.db,
            String(parsed.positional[2]),
            conductor.clock.now(),
            parsed.flags.reason as string | undefined,
          ),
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
            (parsed.flags.body as string | undefined) ?? null,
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
      print(listApprovals(conductor.db, parsed.flags.status as ApprovalStatus | undefined), ctx.out);
      return 0;
    case "approve":
      print(await conductor.decide(String(sub), "approved", "cli", parsed.flags.reason as string | undefined), ctx.out);
      return 0;
    case "deny":
      print(await conductor.decide(String(sub), "denied", "cli", parsed.flags.reason as string | undefined), ctx.out);
      return 0;
    case "budget":
      print(listBudgets(conductor.db), ctx.out);
      return 0;
    case "campaign": {
      if (sub === "start") {
        const sessionId = findSessionId(conductor, String(parsed.flags.session));
        const target = getSession(conductor.db, sessionId)!;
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
      print(conductor.listCampaigns(parsed.positional[2] as never), ctx.out);
      return 0;
    }
    case "compaction-stats":
      print(conductor.compactionStats(parsed.flags.days ? Number(parsed.flags.days) : undefined), ctx.out);
      return 0;
    case "models": {
      if (sub === "set") {
        const role = parsed.positional[2] as "plan" | "execute" | "review" | undefined;
        const models = parsed.positional.slice(3);
        if (!role || !["plan", "execute", "review"].includes(role) || models.length === 0) {
          throw new ConductorError("invalid_input", "usage: conductor models set <plan|execute|review> <model...>");
        }
        const configPath = defaultConfigPath(parsed.flags.config as string | undefined);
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
          kind: parsed.flags.kind as string | undefined,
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
      const { selfCheck } = await import("../selfcheck");
      const results = selfCheck(conductor, { fix: parsed.flags["dry-run"] !== true });
      print(results, ctx.out);
      return results.some((r) => r.status === "blocked") ? 1 : 0;
    }
    case "doctor":
      print(await doctor(ctx), ctx.out);
      return 0;
    case "mcp":
      await serveMcpStdio(conductor);
      return 0;
    case "daemon": {
      const { acquireDaemonLock } = await import("../selfcheck");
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
          server.stop();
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
