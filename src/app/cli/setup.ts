import { existsSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { resolveConfig } from "#src/app/config-source.ts";
import { McpHttpClient } from "#src/app/mcp-http.ts";
import { createModelCatalog } from "#src/capabilities/models/index.ts";
import { getSession } from "#src/capabilities/sessions/index.ts";
import { openRegistry, type Registry } from "#src/engine/registry.ts";
import { type Conductor, jsonLogger } from "#src/engine/service.ts";
import { createIntegration, type Integration } from "#src/runtime/integrations.ts";
import { createNotifiers } from "#src/runtime/notify.ts";
import { OpenCodeProgram } from "#src/runtime/program/opencode-program.ts";
import { GenericHttpAdapter, OpenCodeAdapter, type RuntimeAdapter, T3CodeAdapter } from "#src/runtime/runtime.ts";
import { T3CliAdapter } from "#src/runtime/t3-cli.ts";
import { type ConductorConfig, t3Transport } from "#src/shared/config.ts";
import { ConductorError, mustExist, textOf } from "#src/shared/core.ts";
import type { Database } from "#src/shared/db.ts";
import { createRotatingLogger } from "#src/shared/logging.ts";
import { checkedRow, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { workspaceStateDir } from "#src/shared/state-dir.ts";
import { InMemoryMetrics } from "#src/telemetry/metrics.ts";
import { createSoundPlayer } from "#src/telemetry/sound.ts";

const doctorRowSchema = z.object({ integrity_check: z.string() });

export interface CliContext {
  conductor: Conductor;
  config: ConductorConfig;
  db: Database;
  registry?: Registry | undefined;
  metrics?: InMemoryMetrics | undefined;
  out: (text: string) => void;
  err: (text: string) => void;
}

interface Parsed {
  positionalArgs: string[];
  flags: Record<string, string | boolean>;
  /** Repeated flags, in order (for example --var a=1 --var b=2). */
  repeated: Record<string, string[]>;
}

export function parseArgs(argv: string[]): Parsed {
  const positionalArgs: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const repeated: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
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
      positionalArgs.push(arg);
    }
  }
  return { positionalArgs, flags, repeated };
}

/** The longest a run may take when the owner set no limit. */
const MAX_AGENT_MS = 6 * 60 * 60_000;

export function createRuntime(config: ConductorConfig, workspaceRoot: string): RuntimeAdapter {
  switch (config.runtime.id) {
    case "opencode":
      if (config.runtime.opencode) {
        return new OpenCodeProgram({
          settings: config.runtime.opencode,
          projectPath: workspaceRoot,
          stateDir: join(workspaceStateDir(workspaceRoot), "agent"),
          limitMs: config.daemon.maxRunMs || MAX_AGENT_MS,
          ownPorts: [config.http.port],
        });
      }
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
      const t3 = config.runtime.t3code;
      const mode = t3Transport(config);
      if (mode === "mcp") {
        if (!t3?.mcpUrl)
          throw new ConductorError("invalid_input", "the t3code mcp transport needs runtime.t3code.mcpUrl");
        return new T3CodeAdapter(new McpHttpClient({ url: t3.mcpUrl }), {
          projectId: t3.projectId,
          runtimeMode: t3.runtimeMode,
          modelSelection: t3.provider && t3.model ? { provider: t3.provider, model: t3.model } : undefined,
        });
      }
      return new T3CliAdapter({
        projectPath: t3?.projectPath ?? config.workspaceRoot ?? process.cwd(),
        bin: t3?.bin,
        baseDir: t3?.baseDir,
        provider: t3?.provider,
        model: t3?.model,
      });
    }
    default:
      throw new ConductorError("invalid_input", `unknown runtime ${textOf(config.runtime.id)}`);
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
  // The token lives in Conductor's own state folder: inside the project, the
  // agent could read it and call the owner API.
  const path = join(workspaceStateDir(workspaceRoot), "token");
  if (existsSync(path)) return readFileSync(path, "utf8").trim();
  const token = crypto.randomUUID().replace(/-/g, "");
  writeFileSync(path, token, { mode: 0o600 });
  return token;
}

export function buildConductor(
  options: {
    configPath?: string | undefined;
    dbPath?: string | undefined;
    ownerId?: string | undefined;
    database?: string | undefined;
  } = {},
): CliContext {
  // Conductor's own config only: a conductor.json in the project is ignored.
  const source = resolveConfig({ explicitPath: options.configPath, cwd: process.cwd(), env: process.env });
  const { config, configPath, workspaceRoot } = source;
  const runtime = createRuntime(config, workspaceRoot);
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
  if (source.ignoredProjectConfig) {
    conductor.logger.warn("the project's conductor.json is ignored; Conductor reads only its own config", {
      ignored: source.ignoredProjectConfig,
      configPath,
    });
  }
  const isExisting = checkedRow(
    idRowSchema,
    db.query("SELECT id FROM workspaces WHERE root_path = ?").get(workspaceRoot),
  );
  if (!isExisting) {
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

export function findSessionId(conductor: Conductor, sessionRef: string): string {
  const byId = getSession(conductor.db, sessionRef);
  if (byId) return byId.id;
  const byRuntime = checkedRow(
    idRowSchema,
    conductor.db.query("SELECT id FROM sessions WHERE runtime_session_id = ?").get(sessionRef),
  );
  if (byRuntime) return byRuntime.id;
  throw new ConductorError("not_found", `session ${sessionRef}`);
}

export async function doctor(ctx: CliContext): Promise<Record<string, unknown>> {
  const checks: Record<string, unknown>[] = [];
  const integrity = mustExist(checkedRow(doctorRowSchema, ctx.db.query("PRAGMA integrity_check").get()), "row");
  checks.push({
    check: "database_integrity",
    ok: integrity.integrity_check === "ok",
    detail: integrity.integrity_check,
  });
  const migrations = ctx.db.query("SELECT version, name FROM schema_migrations ORDER BY version").all();
  checks.push({ check: "migrations", ok: true, detail: migrations });
  const leases = mustExist(
    checkedRow(
      countRowSchema,
      ctx.db
        .query("SELECT COUNT(*) AS n FROM leases WHERE released_at IS NULL AND expires_at <= ?")
        .get(ctx.conductor.clock.now()),
    ),
    "row",
  );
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
  return { ok: checks.every((c) => c["ok"] !== false), checks };
}

export function print(document: unknown, out: (text: string) => void): void {
  out(JSON.stringify(document, null, 2));
}
