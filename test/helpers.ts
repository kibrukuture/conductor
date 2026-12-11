import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import type { CheckVerdict, ConductorCheck } from "#src/capabilities/enforcement/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { contentOf, decodeMcpReply, decodeToolCall, numberOf, recordOf } from "#src/runtime/payloads.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { ConductorError, FixedClock, mustExist, textOf, unknownList } from "#src/shared/core.ts";
import { type Database, openDatabase } from "#src/shared/db.ts";

export interface TestCtx {
  db: Database;
  clock: FixedClock;
  runtime: FakeRuntime;
  conductor: Conductor;
  root: string;
  workspaceId: string;
  sessionId: string;
}

/**
 * A Conductor check that always passes, for tests that are not about
 * enforcement and whose workspaces are not git repositories. Enforcement tests
 * use the real checker on fixture repositories instead. Production has no such
 * stand-in: a Conductor built without one runs the real checker.
 */
export const standInCompliantCheck: ConductorCheck = (): CheckVerdict => ({
  state: "compliant",
  diagnostics: [],
  treeHash: "stand-in",
  checkerVersion: "stand-in",
  durationMs: 0,
});

export function makeCtx(
  options: {
    db?: Database;
    dbPath?: string;
    clock?: FixedClock;
    root?: string;
    runtime?: FakeRuntime;
    ownerId?: string;
    attach?: boolean;
    sessionRuntimeId?: string;
    config?: ConductorConfig;
    /** The Conductor-owned config file that model and budget changes save to. */
    configPath?: string;
    /** The Conductor check; left out, the always-compliant stand-in. */
    checkTarget?: ConductorCheck;
  } = {},
): TestCtx {
  const db = options.db ?? openDatabase(options.dbPath ?? ":memory:");
  const clock = options.clock ?? new FixedClock(1_700_000_000_000);
  const root = options.root ?? mkdtempSync(join(tmpdir(), "conductor-test-"));
  const runtime =
    options.runtime ??
    new FakeRuntime({
      now: () => clock.now(),
      onPrompt: (_sessionId, prompt) => {
        const key = /## Current step\n(\w+):/.exec(prompt)?.[1];
        const repairing = /## Previous attempt\n(?!\(none\))/.test(prompt);
        if (key === "s1") writeFileSync(join(root, "a.txt"), "one");
        if (key === "s2") writeFileSync(join(root, "b.txt"), repairing ? "good" : "bad");
        if (key === "s3") writeFileSync(join(root, "c.txt"), "three");
        // Handed a failed final check, the fake agent fixes it.
        if (prompt.includes("Make the final check pass")) writeFileSync(join(root, "fixed.txt"), "fixed");
      },
    });
  const sessionRuntimeId = options.sessionRuntimeId ?? "rt-1";
  runtime.addSession(sessionRuntimeId, "ws");
  const config =
    options.config ??
    ({
      ...DEFAULT_CONFIG,
    } satisfies ConductorConfig);
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: options.ownerId ?? "daemon-a",
    workspaceRoot: root,
    config,
    ...(options.configPath ? { configPath: options.configPath } : {}),
    checkTarget: options.checkTarget ?? standInCompliantCheck,
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "test", rootPath: root }),
    "conductor.registerWorkspace({ name:  test , rootPa",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: sessionRuntimeId });
  if (options.attach) conductor.attachSession(session.id, "tester");
  return { db, clock, runtime, conductor, root, workspaceId: workspace.id, sessionId: session.id };
}

/**
 * A fresh, empty project folder. Conductor refuses a project folder that
 * contains its own state, so a test never uses a shared folder like /tmp,
 * which on Linux also holds the test state folder.
 */
export function projectDir(): string {
  return mkdtempSync(join(tmpdir(), "conductor-project-"));
}

export const THREE_STEPS = [
  {
    key: "s1",
    title: "first",
    description: "write a.txt",
    acceptance: [{ kind: "file" as const, path: "a.txt", contains: "one" }],
  },
  {
    key: "s2",
    title: "second",
    description: "write b.txt",
    dependsOn: ["s1"],
    acceptance: [{ kind: "file" as const, path: "b.txt", contains: "good" }],
  },
  {
    key: "s3",
    title: "third",
    description: "write c.txt",
    dependsOn: ["s2"],
    acceptance: [{ kind: "file" as const, path: "c.txt", contains: "three" }],
  },
];

/** A fetch double with the real fetch signature and no cast. */
export function fetchDouble(
  handler: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>,
): typeof fetch {
  const fn = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => handler(input, init);
  return Object.assign(fn, { preconnect: fetch.preconnect });
}

/** A ConductorError from an unknown catch value, narrowed by instanceof. */
export function errorOf(input: unknown): ConductorError {
  if (input instanceof ConductorError) return input;
  throw new Error(`expected ConductorError, got ${String(input)}`);
}

/** An HTTP JSON body as a record, decoded rather than cast. */
export async function jsonObject(response: Response): Promise<Record<string, unknown>> {
  return recordOf(await response.json());
}

/** The tool-call result of an MCP reply, decoded at the boundary. */
export function toolResultOf(reply: unknown): { content: { type?: string; text: string }[]; isError: boolean } {
  const decoded = decodeMcpReply(reply);
  const call = decodeToolCall(decoded ? decoded.result : reply);
  return { content: contentOf(call?.content ?? []), isError: call?.isError === true };
}

/** Request headers as a record, decoded rather than cast. */
export function headersOf(init: { headers?: unknown } | undefined): Record<string, string> {
  const headers = recordOf(init?.headers ?? {});
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

/** A JSON value decoded with an explicit schema, so a test never casts a body. */
export function decoded<T>(input: unknown, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error(`unexpected shape: ${parsed.error.message}`);
  return parsed.data;
}

/** JSON text decoded to a record without an assertion. */
export function jsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  return recordOf(parsed);
}

export function recordIn(record: Record<string, unknown>, key: string): Record<string, unknown> {
  return recordOf(record[key]);
}

export function listIn(record: Record<string, unknown>, key: string): unknown[] {
  return unknownList(record[key]);
}

export function numberIn(record: Record<string, unknown>, key: string, fallback = 0): number {
  return numberOf(record[key]) ?? fallback;
}

export function textIn(record: Record<string, unknown>, key: string): string {
  return textOf(record[key]);
}

export function recordsOf(value: unknown): Record<string, unknown>[] {
  return unknownList(value).map((entry) => recordOf(entry));
}

/** The rejection a promise produced, or null when it fulfilled. */
export async function rejectionOf(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
    return null;
  } catch (error) {
    return error;
  }
}

/** The message of a thrown value, without losing Error messages to JSON. */
export function messageOf(input: unknown): string {
  return input instanceof Error ? input.message : textOf(input);
}

/**
 * A pending approval, for tests of the approval plumbing (outbox, notifiers,
 * metrics). Plans never create one any more: no human approves a plan.
 */
export function pendingApproval(conductor: Conductor, now: number, sessionId: string | null = null) {
  return conductor.requestApproval({
    sessionId,
    planId: null,
    stepId: null,
    kind: "destructive_action",
    payload: { scope: "test" },
    channel: "cli",
    expiresAt: now + 3_600_000,
    now,
  });
}
