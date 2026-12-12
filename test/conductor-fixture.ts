import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckVerdict, ConductorCheck, ProjectTestRun } from "#src/capabilities/enforcement/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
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

/** The same for the whole of Conductor's say over a project: nothing is written into it, and no test of it runs. */
export const standInProject = {
  checkTarget: standInCompliantCheck,
  prepareProject: (): void => undefined,
  testTarget: (): Promise<null> => Promise.resolve(null),
};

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
    /** The run of the project's tests; left out, they always pass. */
    testTarget?: ProjectTestRun;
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
    ...standInProject,
    ...(options.checkTarget ? { checkTarget: options.checkTarget } : {}),
    ...(options.testTarget ? { testTarget: options.testTarget } : {}),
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
