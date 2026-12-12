import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { getIntegrationCursor } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime, type RuntimeEvent } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema } from "#src/shared/schema.ts";
import { projectDir } from "#test/conductor-fixture.ts";

const PROJECT_ROOT = projectDir();

class StreamingRuntime extends FakeRuntime {
  readonly cursors: (string | undefined)[] = [];
  private backlog: RuntimeEvent[];
  private dropAfter: number;
  private connections = 0;

  constructor(events: RuntimeEvent[], dropAfter = 2) {
    super();
    this.backlog = events;
    this.dropAfter = dropAfter;
  }

  override capabilities() {
    return { ...super.capabilities(), streaming: true };
  }

  override async *subscribeEvents(cursor?: string): AsyncIterable<RuntimeEvent> {
    await Promise.resolve();
    this.cursors.push(cursor);
    this.connections++;
    const start = cursor ? this.backlog.findIndex((e) => e.sourceEventId === cursor) + 1 : 0;
    let sent = 0;
    for (const event of this.backlog.slice(start)) {
      yield event;
      sent++;
      if (this.connections === 1 && sent >= this.dropAfter) {
        throw new Error("connection dropped");
      }
    }
  }
}

const event = (id: string): RuntimeEvent => ({
  source: "opencode",
  sourceEventId: id,
  type: "session.idle",
  payload: { sessionId: "rt-1" },
  receivedAt: 1,
});

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!check() && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("persistent runtime event cursor", () => {
  test("a reconnect resumes from the last consumed event and nothing is ingested twice", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const runtime = new StreamingRuntime([event("e1"), event("e2"), event("e3")]);
    runtime.addSession("rt-1", "ws");
    const conductor = new Conductor({ db, clock, runtime, ownerId: "cursor", workspaceRoot: PROJECT_ROOT });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "c", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  c , rootPath:",
    );
    conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });

    conductor.startEventStream();
    await waitFor(() => getIntegrationCursor(db, "runtime:opencode") === "e3");
    conductor.stopEventStream();

    // First connection starts empty, the reconnect resumes after e2.
    expect(runtime.cursors.slice(0, 2)).toEqual([undefined, "e2"]);
    expect(getIntegrationCursor(db, "runtime:opencode")).toBe("e3");
    const rows = checkedRows(
      z.object({ source_event_id: z.string(), n: z.number() }),
      db.query("SELECT source_event_id, COUNT(*) AS n FROM events GROUP BY source_event_id").all(),
    );
    expect(rows.map((r) => r.source_event_id).sort()).toEqual(["e1", "e2", "e3"]);
    expect(rows.every((r) => r.n === 1)).toBe(true);

    // Simulated restart: the cursor is read back and the stream resumes after e3.
    const restarted = new StreamingRuntime([event("e1"), event("e2"), event("e3")]);
    const conductor2 = new Conductor({
      db,
      clock,
      runtime: restarted,
      ownerId: "cursor-2",
      workspaceRoot: PROJECT_ROOT,
    });
    conductor2.startEventStream();
    await waitFor(() => restarted.cursors.length > 0);
    conductor2.stopEventStream();
    expect(restarted.cursors[0]).toBe("e3");
    expect(mustExistRow(checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM events").get()), "row").n).toBe(
      3,
    );
  });
});
