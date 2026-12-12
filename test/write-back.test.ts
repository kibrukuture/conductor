import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { setTaskStatus, upsertTask } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import { GitHubIntegration, LinearIntegration } from "#src/runtime/integrations.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { fetchDouble, jsonRecord, messageOf, recordIn, rejectionOf, textIn } from "#test/checked-reads.ts";
import { standInCompliantCheck } from "#test/conductor-fixture.ts";

function mockFetch(handler: (url: string, init?: RequestInit) => Response): {
  fetch: typeof fetch;
  calls: { url: string; body?: string | undefined }[];
} {
  const calls: { url: string; body?: string | undefined }[] = [];
  const urlOf = (input: string | URL | Request): string =>
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  return {
    calls,
    fetch: fetchDouble(async (input: string | URL | Request, init?: RequestInit) => {
      await Promise.resolve();
      calls.push({ url: urlOf(input), body: typeof init?.body === "string" ? init.body : undefined });
      return handler(urlOf(input), init);
    }),
  };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

describe("integration report", () => {
  test("linear sends a commentCreate mutation for the issue", async () => {
    const mock = mockFetch(() => json({ data: { commentCreate: { success: true } } }));
    const integration = new LinearIntegration({ token: "lin", fetch: mock.fetch });
    await integration.report({ title: "Plan done", body: "3/3 steps", sourceId: "issue-1" });
    const sent = jsonRecord(mustExist(mustExist(mock.calls[0], "mock.calls[0]").body, "mock.calls[0]!.body"));
    expect(textIn(sent, "query")).toContain("commentCreate");
    const variables = recordIn(sent, "variables");
    expect(textIn(variables, "issueId")).toBe("issue-1");
    expect(textIn(variables, "body")).toContain("Plan done");
    expect(mustExist(mock.calls[0], "mock.calls[0]").url).toContain("/graphql");
  });

  test("linear without a source id refuses", async () => {
    const integration = new LinearIntegration({ token: "lin", fetch: mockFetch(() => json({})).fetch });
    const failure = await rejectionOf(integration.report({ title: "x", body: "y" }));
    expect(messageOf(failure)).toMatch(/source issue id/);
  });

  test("github posts an issue comment", async () => {
    const mock = mockFetch(() => json({ id: 1 }));
    const integration = new GitHubIntegration({ token: "gh", owner: "o", repo: "r", fetch: mock.fetch });
    await integration.report({ title: "Plan done", body: "all good", sourceId: "o/r#7" });
    expect(mustExist(mock.calls[0], "mock.calls[0]").url).toContain("/repos/o/r/issues/7/comments");
    expect(
      textIn(jsonRecord(mustExist(mustExist(mock.calls[0], "mock.calls[0]").body, "mock.calls[0]!.body")), "body"),
    ).toContain("Plan done");
  });
});

function setup(options: { writeBack: boolean; failing?: boolean }) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-writeback-"));
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const mock = mockFetch(() =>
    options.failing ? json({ error: "boom" }, 500) : json({ data: { commentCreate: { success: true } } }),
  );
  const integration = new LinearIntegration({ token: "lin", fetch: mock.fetch });
  const conductor = new Conductor({
    checkTarget: standInCompliantCheck,
    db,
    clock,
    runtime,
    integrations: [integration],
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy },
      integrations: { linear: { enabled: true, writeBack: options.writeBack } },
    },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "w", rootPath: root }),
    "conductor.registerWorkspace({ name:  w , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, clock, runtime, conductor, session, mock };
}

async function donePlan(ctx: ReturnType<typeof setup>) {
  const task = upsertTask(ctx.db, {
    source: "linear",
    sourceId: "issue-1",
    title: "fix it",
    url: "https://linear/issue-1",
    dedupeKey: "linear:issue-1",
    now: ctx.clock.now(),
  }).task;
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.session.id,
    title: "the fix",
    goal: "g",
    steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
  });
  setTaskStatus(ctx.db, task.id, "planned", ctx.clock.now(), plan.id);
  ctx.conductor.submitPlan(plan.id);
  for (let i = 0; i < 10 && getPlan(ctx.db, plan.id)?.status !== "done"; i++) await ctx.conductor.tick();
  expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
  return plan;
}

describe("conductor write-back", () => {
  test("a finished task-linked plan reports once when enabled", async () => {
    const ctx = setup({ writeBack: true });
    await donePlan(ctx);
    await ctx.conductor.processOutbox();
    await ctx.conductor.processOutbox();
    expect(ctx.mock.calls.length).toBe(1);
    const sent = jsonRecord(
      mustExist(mustExist(ctx.mock.calls[0], "ctx.mock.calls[0]").body, "ctx.mock.calls[0]!.body"),
    );
    const variables = recordIn(sent, "variables");
    expect(textIn(variables, "issueId")).toBe("issue-1");
    // The marker makes a duplicate detectable even though Linear cannot dedupe.
    expect(textIn(variables, "body")).toContain("<!-- conductor:writeback:");
  });

  test("a duplicate webhook delivery creates one task", async () => {
    const ctx = setup({ writeBack: false });
    const event = {
      source: "linear",
      sourceEventId: "issue:dup:t",
      type: "integration_task_created" as const,
      payload: {
        task: { source: "linear", sourceId: "dup", title: "dup", dedupeKey: "linear:issue:dup:t" },
        raw: {},
      },
      receivedAt: ctx.clock.now(),
    };
    expect(ctx.conductor.ingestIntegrationEvent(event)).toBe(true);
    expect(ctx.conductor.ingestIntegrationEvent(event)).toBe(false);
    await ctx.conductor.processOutbox();
    await ctx.conductor.processOutbox();
    expect(
      mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM tasks").get()), "row").n,
    ).toBe(1);
  });

  test("write-back disabled sends nothing", async () => {
    const ctx = setup({ writeBack: false });
    await donePlan(ctx);
    await ctx.conductor.processOutbox();
    expect(ctx.mock.calls.length).toBe(0);
  });

  test("a failing write-back retries without changing the plan status", async () => {
    const ctx = setup({ writeBack: true, failing: true });
    const plan = await donePlan(ctx);
    await ctx.conductor.processOutbox();
    // The integration retries the HTTP call, then the outbox keeps the item.
    expect(ctx.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
    const row = mustExistRow(
      checkedRow(
        z.object({ status: z.string(), attempts: z.number() }),
        ctx.db.query("SELECT status, attempts FROM outbox WHERE topic = 'integration.write_back'").get(),
      ),
      "row",
    );
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
  });
});
