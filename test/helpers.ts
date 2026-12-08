import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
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
      },
    });
  const sessionRuntimeId = options.sessionRuntimeId ?? "rt-1";
  runtime.addSession(sessionRuntimeId, "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: options.ownerId ?? "daemon-a",
    workspaceRoot: root,
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "test", rootPath: root }),
    "conductor.registerWorkspace({ name:  test , rootPa",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: sessionRuntimeId });
  if (options.attach) conductor.attachSession(session.id, "tester");
  return { db, clock, runtime, conductor, root, workspaceId: workspace.id, sessionId: session.id };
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
