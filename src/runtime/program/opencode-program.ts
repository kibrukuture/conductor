import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLiveAgent } from "#src/runtime/program/live-agent.ts";
import { ModelHost, type ModelTarget } from "#src/runtime/program/model-gate.ts";
import { readLastAction, readOpenCodeOutput } from "#src/runtime/program/opencode-output.ts";
import {
  lastWriteAt,
  readErrors,
  readOutput,
  readOutputTail,
  readProgram,
  startProgram,
  stopProgram,
} from "#src/runtime/program/program-run.ts";
import {
  listeningPorts,
  PROGRAM_PATHS,
  sandboxedCommand,
  sandboxProfile,
} from "#src/runtime/program/sandbox-profile.ts";
import type {
  AgentAction,
  AgentUpdate,
  LiveAgent,
  LiveAgentAccess,
  PromptOptions,
  RunHandle,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  TrackedRun,
  WorkspaceRef,
} from "#src/runtime/runtime/types.ts";
import { RuntimeUnavailableError } from "#src/runtime/runtime-failure.ts";
import type { OpenCodeSettings } from "#src/shared/config-types.ts";
import { ConductorError, ulid } from "#src/shared/core.ts";
import { packageLinkPaths } from "#src/shared/state-dir.ts";

export interface OpenCodeProgramOptions {
  /** Asked for every prompt, so a model the owner picks is used from the next step. */
  readonly settings: () => OpenCodeSettings;
  /** The project the agent works on. */
  readonly projectPath: string;
  /** Conductor's own folder for agents, outside every project. */
  readonly stateDir: string;
  readonly limitMs: number;
  /** Closed even when nothing listens there yet. */
  readonly ownPorts?: readonly number[];
  /** Puts the command in the sandbox. Only tests of the run itself replace it. */
  readonly wrapCommand?: (profilePath: string, args: readonly string[]) => string[];
  readonly now?: () => number;
}

/** Longer than a tool and the owner's answer together take. */
const TOOL_LIMIT_MS = 30 * 60_000;
const DEFAULT_PROVIDER = "@opencode/ai/providers/openai-compatible";

/**
 * Tools that reach past the work: questions to a person who is not there,
 * scheduled jobs, OpenCode's own sessions and worktrees, paid media. With
 * `execute` off, every tool is called by its own name and can be refused by it.
 */
const TOOL_RULES = {
  "*": "allow",
  question: "deny",
  execute: "deny",
  skill: "deny",
  "automation*": "deny",
  "generate_*": "deny",
  "opencode_*": "deny",
};

/** The toolbox is the only outside service an agent gets. Its calls may wait for the owner. */
function toolServer({ url, token }: NonNullable<LiveAgentAccess["toolTarget"]>): Readonly<Record<string, unknown>> {
  const limits = { startup: 10_000, catalog: 10_000, execution: TOOL_LIMIT_MS };
  return { type: "remote", url, oauth: false, headers: { Authorization: `Bearer ${token}` }, timeout: limits };
}

/** Run and session ids become folder names. */
function safeId(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new ConductorError("not_found", `no agent session ${id}`);
  return id;
}

/**
 * Runs OpenCode itself, one program per prompt, in a sandbox. The program gets
 * its own home folder and a config Conductor writes: one model provider, no
 * connectors, no plugins, and no instructions from the project or the owner.
 */
export class OpenCodeProgram implements RuntimeAdapter {
  readonly id = "opencode";
  private readonly options: OpenCodeProgramOptions;
  private readonly homeDir: string;
  private readonly configDir: string;
  private readonly sessionsDir: string;
  private readonly now: () => number;
  private readonly modelHost = new ModelHost();

  constructor(options: OpenCodeProgramOptions) {
    this.options = options;
    this.homeDir = join(options.stateDir, "home");
    this.configDir = join(options.stateDir, "config");
    this.sessionsDir = join(options.stateDir, "sessions");
    this.now = options.now ?? (() => Date.now());
  }

  private programPath(): string {
    const { bin } = this.options.settings();
    const path = bin.includes("/") ? bin : Bun.which(bin);
    if (!path || !existsSync(path)) throw new RuntimeUnavailableError(`OpenCode is not installed at ${bin}`, false);
    return realpathSync(path);
  }

  private sessionDir(sessionId: string): string {
    const dir = join(this.sessionsDir, safeId(sessionId));
    if (!existsSync(dir)) throw new ConductorError("not_found", `no agent session ${sessionId}`);
    return dir;
  }

  private runDirs(sessionId: string): string[] {
    const dir = this.sessionDir(sessionId);
    return readdirSync(dir).map((name) => join(dir, name));
  }

  /** The agent's whole configuration. It lies outside every folder the agent can write. */
  private writeConfig(sessionId: string, modelTarget: ModelTarget, toolTarget?: LiveAgentAccess["toolTarget"]): string {
    const { model, provider } = this.options.settings();
    const modelName = model.slice(provider.id.length + 1);
    const config = {
      model,
      autoupdate: false,
      share: "disabled",
      permission: TOOL_RULES,
      // The one search service that answers without a key of the owner's.
      websearch: { provider: "parallel" },
      experimental: { todo: true },
      ...(toolTarget ? { mcp: { servers: { toolbox: toolServer(toolTarget) } } } : {}),
      providers: {
        [provider.id]: {
          name: provider.id,
          package: provider.package ?? DEFAULT_PROVIDER,
          settings: { baseURL: modelTarget.baseUrl, apiKey: modelTarget.apiKey },
          models: {
            [modelName]: {
              name: modelName,
              limit: { context: provider.contextLimit, output: provider.outputLimit },
              ...(provider.images ? { capabilities: { input: ["text", "image"], output: ["text"] } } : {}),
            },
          },
        },
      },
    };
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    const path = join(this.configDir, `${safeId(sessionId)}.json`);
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    return path;
  }

  /** The project is only read, unless the access names a folder in it. */
  private writeProfile(runId: string, programPath: string, modelTarget: ModelTarget, access: LiveAgentAccess): string {
    const providerUrl = new URL(modelTarget.baseUrl);
    const providerPort = Number(providerUrl.port || (providerUrl.protocol === "https:" ? 443 : 80));
    const closedPorts = new Set([...listeningPorts(), ...(this.options.ownPorts ?? [])]);
    closedPorts.delete(providerPort);
    if (access.toolTarget) closedPorts.delete(Number(new URL(access.toolTarget.url).port));
    const projectPath = realpathSync(this.options.projectPath);
    const profile = sandboxProfile({
      closeInstructionsIn: [projectPath, ...access.readPaths, ...access.writePaths],
      readPaths: [
        projectPath,
        realpathSync(this.configDir),
        programPath,
        realpathSync(process.execPath),
        ...access.readPaths,
      ],
      listPaths: packageLinkPaths(projectPath),
      writePaths: [realpathSync(this.homeDir), ...access.writePaths],
      // Conductor runs git here later: what git reads must not come from the agent.
      keptPaths: [join(projectPath, ".git"), ...access.keptPaths],
      // The web is open to an agent, so what it can read it can send: no key is ever readable.
      closeKeysIn: [projectPath, ...access.readPaths, ...access.writePaths],
      closedPorts: [...closedPorts],
    });
    const path = join(this.configDir, `${safeId(runId)}.sb`);
    writeFileSync(path, profile, { mode: 0o600 });
    return path;
  }

  private env(configPath: string): Record<string, string> {
    return {
      HOME: this.homeDir,
      TMPDIR: join(this.homeDir, "tmp"),
      PATH: PROGRAM_PATHS.join(":"),
      LANG: "en_US.UTF-8",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      OPENCODE_CONFIG: configPath,
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    };
  }

  async listSessions(workspace: WorkspaceRef): Promise<RuntimeSession[]> {
    // The health probe asks this: a missing program is an unavailable runtime.
    this.programPath();
    if (!existsSync(this.sessionsDir)) return [];
    const sessions = await Promise.all(readdirSync(this.sessionsDir).map((id) => this.getSession(id)));
    return sessions.map((session) => ({ ...session, workspaceId: workspace.id }));
  }

  getSession(id: string): Promise<RuntimeSession> {
    return Promise.resolve().then(() => {
      const isBusy = this.runDirs(id).some((dir) => readProgram(dir).kind === "running");
      return { id, runtime: this.id, workspaceId: "", status: isBusy ? "busy" : "idle" };
    });
  }

  createSession(workspace: WorkspaceRef, seed?: { title?: string; message?: string }): Promise<RuntimeSession> {
    // Nothing is sent yet: OpenCode creates the session with its first prompt.
    const id = `ses_${ulid()}`;
    mkdirSync(join(this.sessionsDir, id), { recursive: true, mode: 0o700 });
    return Promise.resolve({ id, runtime: this.id, workspaceId: workspace.id, title: seed?.title, status: "idle" });
  }

  async sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle> {
    const runId = safeId(options.idempotencyKey);
    const runDir = join(this.sessionDir(sessionId), runId);
    const runHandle = { runtimeRunId: runId, sessionId, idempotencyKey: runId, startedAt: this.now() };
    if (existsSync(runDir)) return { ...runHandle, deduplicated: true };
    if ((await this.getSession(sessionId)).status === "busy") {
      throw new ConductorError("conflict", `agent session ${sessionId} is still working`, undefined, true);
    }
    const { programPath, configPath, modelTarget } = this.prepare(sessionId);
    const worktree = options.worktree ? realpathSync(options.worktree) : null;
    const { model } = this.options.settings();
    // OpenCode ties a session to the folder it began in, and every try has a folder of its own.
    const threadId = worktree ? `ses_${runId}` : sessionId;
    const args = ["run", "--standalone", "--format", "json", "--auto", "--model", model, "--session", threadId];
    const files = (options.files ?? []).filter((path) => existsSync(path)).map((path) => realpathSync(path));
    args.push(...files.flatMap((path) => ["--file", path]));
    const profilePath = this.writeProfile(runId, programPath, modelTarget, {
      readPaths: files,
      writePaths: worktree ? [worktree] : [],
      keptPaths: worktree ? [join(worktree, ".git")] : [],
    });
    startProgram(runDir, {
      command: (this.options.wrapCommand ?? sandboxedCommand)(profilePath, [programPath, ...args]),
      cwd: worktree ?? realpathSync(this.options.projectPath),
      env: this.env(configPath),
      prompt,
      limitMs: this.options.limitMs,
    });
    return runHandle;
  }

  private prepare(
    sessionId: string,
    toolTarget?: LiveAgentAccess["toolTarget"],
  ): {
    readonly programPath: string;
    readonly configPath: string;
    readonly modelTarget: ModelTarget;
  } {
    const modelTarget = this.modelHost.targetFor(this.options.settings().provider, sessionId);
    const programPath = this.programPath();
    mkdirSync(join(this.homeDir, "tmp"), { recursive: true, mode: 0o700 });
    return { programPath, configPath: this.writeConfig(sessionId, modelTarget, toolTarget), modelTarget };
  }

  openLiveAgent(access: LiveAgentAccess, onLater: (update: AgentUpdate) => void): LiveAgent {
    const chatId = `chat_${ulid()}`;
    const { programPath, configPath, modelTarget } = this.prepare(chatId, access.toolTarget);
    const profilePath = this.writeProfile(chatId, programPath, modelTarget, access);
    const spec = {
      command: (this.options.wrapCommand ?? sandboxedCommand)(profilePath, [programPath, "acp"]),
      cwd: realpathSync(this.options.projectPath),
      env: this.env(configPath),
    };
    return openLiveAgent(spec, onLater);
  }

  interrupt(sessionId: string): Promise<void> {
    return Promise.resolve().then(() => {
      for (const dir of this.runDirs(sessionId)) stopProgram(dir);
    });
  }

  replyPermission(): Promise<void> {
    return Promise.reject(new ConductorError("policy_denied", "a sandboxed agent asks for no permission"));
  }

  async *subscribeEvents(): AsyncIterable<RuntimeEvent> {
    // Runs are followed by poll().
  }

  activity(sessionId: string): Promise<number | null> {
    return Promise.resolve().then(() => {
      const times = this.runDirs(sessionId).flatMap((dir) => lastWriteAt(dir) ?? []);
      return times.length > 0 ? Math.max(...times) : null;
    });
  }

  async lastAction(sessionId: string): Promise<AgentAction | null> {
    const newest = this.runDirs(sessionId)
      .map((dir) => ({ dir, at: lastWriteAt(dir) ?? 0 }))
      .toSorted((a, b) => b.at - a.at)[0];
    if (!newest) return null;
    return readLastAction(await readOutputTail(newest.dir));
  }

  poll(trackedRuns: TrackedRun[] = []): Promise<RuntimeEvent[]> {
    return Promise.resolve().then(() => trackedRuns.flatMap((run) => this.readRun(run) ?? []));
  }

  private readRun(run: TrackedRun): RuntimeEvent | null {
    const dir = join(this.sessionsDir, safeId(run.sessionId), safeId(run.runId));
    // A run that has not been sent yet has no folder.
    if (!existsSync(dir)) return null;
    const state = readProgram(dir);
    if (state.kind === "running") return null;
    const { reply, error } = readOpenCodeOutput(readOutput(dir));
    const base = { sessionId: run.sessionId, runtimeSessionId: run.sessionId, idempotencyKey: run.runId };
    const hasFinished = state.kind === "exited" && state.code === 0 && error === null && reply !== "";
    const cause =
      error ??
      (state.kind === "lost"
        ? "the agent program stopped without an exit code"
        : `the agent program ended with exit code ${state.code} and no reply`);
    const detail = error === null ? readErrors(dir) : "";
    return {
      source: this.id,
      sourceEventId: `${run.runId}:ended`,
      type: hasFinished ? "turn_completed" : "run_failed",
      payload: hasFinished
        ? { ...base, summary: reply, summaryChars: reply.length }
        : // The program or its model broke off; that says nothing about the work.
          { ...base, error: detail ? `${cause}: ${detail}` : cause, runtimeFailure: "turn_broken" },
      receivedAt: this.now(),
    };
  }

  capabilities(): RuntimeCapabilities {
    return { approvals: false, questions: false, mcp: false, worktrees: true, streaming: false };
  }
}
