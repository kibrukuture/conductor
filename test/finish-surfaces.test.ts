import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttpServer } from "#src/app/http.ts";
import { recordFinishDetails, recordFinishWaiting } from "#src/capabilities/plans/adapters/finish-record.ts";
import { setPlanFinishStatus } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import { statusPlan } from "#src/engine/status-model.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { asRecord, FixedClock, mustExist, parseJson, recordList } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;
const servers: ReturnType<typeof startHttpServer>[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
});

interface SurfaceEnv {
  readonly root: string;
  readonly dbPath: string;
  readonly planId: string;
  readonly finishFields: unknown;
}

function seed(): SurfaceEnv {
  const root = mkdtempSync(join(tmpdir(), "conductor-surfaces-"));
  const dbPath = join(mkdtempSync(join(tmpdir(), "conductor-state-db-")), "conductor.db");
  const db = openDatabase(dbPath);
  const clock = new FixedClock(NOW);
  const runtime = new FakeRuntime({ now: () => clock.now(), onPrompt: () => {} });
  runtime.addSession("rt-surfaces", "ws");
  const conductor = new Conductor({ db, clock, runtime, ownerId: "surfaces", workspaceRoot: root });
  const workspace = mustExist(conductor.registerWorkspace({ name: "surfaces", rootPath: root }), "workspace");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-surfaces" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "finish surfaces",
    goal: "one finish on every surface",
    steps: [
      {
        key: "s1",
        title: "first",
        description: "do the work",
        acceptance: [{ kind: "command", command: "true" }],
      },
    ],
  });
  db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
  expect(setPlanFinishStatus(db, plan.id, "pending", NOW)).toBe(true);
  recordFinishWaiting(db, plan.id, { number: 9, url: "https://example/9", headSha: "head-9" }, NOW, {
    status: "pending",
    runUrl: "https://ci/9",
    startedAt: NOW - 60_000,
  });
  recordFinishDetails(db, plan.id, { nextRetryAt: NOW + 30_000 }, NOW);
  expect(setPlanFinishStatus(db, plan.id, "waiting", NOW)).toBe(true);
  const finishFields = mustExist(statusPlan(db, plan.id), "view").finish;
  db.close();
  return { root, dbPath, planId: plan.id, finishFields };
}

function outputOf(text: string): Record<string, unknown> {
  const start = text.indexOf("{\n");
  if (start < 0) throw new Error(`no JSON document in output: ${text.slice(0, 200)}`);
  return parseJson<Record<string, unknown>>(text.slice(start), {});
}

function plansOf(body: Record<string, unknown>): Record<string, unknown>[] {
  const plans = body["plans"];
  if (!Array.isArray(plans)) throw new Error("surface did not return plans");
  return recordList(plans);
}

function planEntry(body: Record<string, unknown>, planId: string): Record<string, unknown> {
  return mustExist(
    plansOf(body).find((entry) => entry["id"] === planId),
    "plan on the surface",
  );
}

function cliEnv(env: SurfaceEnv): Record<string, string | undefined> {
  return {
    ...process.env,
    CONDUCTOR_WORKSPACE: env.root,
    CONDUCTOR_DATABASE: env.dbPath,
    CONDUCTOR_RUNTIME: "opencode",
  };
}

async function runCli(env: SurfaceEnv, args: string[]): Promise<{ stdout: string; stderr: string; exit: number }> {
  const proc = Bun.spawn(["bun", "run", "bin/conductor.ts", ...args], {
    cwd: process.cwd(),
    env: cliEnv(env),
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exit = await proc.exited;
  return { stdout, stderr, exit };
}

describe("the finish on every surface", () => {
  test("the status card, CLI and MCP carry the same finish fields from one view", async () => {
    const env = seed();

    const conductor = new Conductor({
      db: openDatabase(env.dbPath),
      clock: new FixedClock(NOW),
      runtime: new FakeRuntime({ now: () => NOW, onPrompt: () => {} }),
      ownerId: "surfaces",
      workspaceRoot: env.root,
    });
    const server = startHttpServer(conductor, { token: "surfaces", port: 0 });
    servers.push(server);
    const card = parseJson<Record<string, unknown>>(
      await (await fetch(`http://127.0.0.1:${server.port}/status-card.json`)).text(),
      {},
    );
    expect(planEntry(card, env.planId)["finish"]).toEqual(env.finishFields);
    await server.stop(true);
    servers.splice(0);
    conductor.db.close();

    const show = await runCli(env, ["plan", "show", env.planId]);
    expect(show.exit).toBe(0);
    const showBody = outputOf(show.stdout);
    expect(showBody["finish"]).toEqual(env.finishFields);
    expect(asRecord(showBody["plan"])).not.toBeNull();
    expect(Array.isArray(showBody["steps"])).toBe(true);

    const status = await runCli(env, ["status"]);
    expect(status.exit).toBe(0);
    expect(planEntry(outputOf(status.stdout), env.planId)["finish"]).toEqual(env.finishFields);

    const proc = Bun.spawn(["bun", "run", "bin/conductor.ts", "mcp"], {
      cwd: process.cwd(),
      env: cliEnv(env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "conductor_status", arguments: {} },
      })}\n`,
    );
    await proc.stdin.end();
    const mcpText = await new Response(proc.stdout).text();
    await proc.exited;
    const response = parseJson<Record<string, unknown>>(mcpText.split("\n")[0] ?? "", {});
    const result = mustExist(response["result"], "mcp result");
    expect(asRecord(result)).not.toBeNull();
    const resultRecord = asRecord(result);
    if (!resultRecord) throw new Error("mcp result is not an object");
    expect(resultRecord["isError"]).toBe(false);
    const content = resultRecord["content"];
    const list: unknown[] = Array.isArray(content) ? content : [];
    const first = list[0];
    const firstRecord = asRecord(first);
    if (!firstRecord) throw new Error("mcp content missing");
    const text = firstRecord["text"];
    if (typeof text !== "string") throw new Error("mcp text missing");
    expect(planEntry(parseJson<Record<string, unknown>>(text, {}), env.planId)["finish"]).toEqual(env.finishFields);
  });

  test("an unknown plan is refused by the CLI with a non-zero exit", async () => {
    const env = seed();
    const show = await runCli(env, ["plan", "show", "01MNOTAPLAN"]);
    expect(show.exit).toBe(1);
    expect(show.stderr).toContain("plan 01MNOTAPLAN");
  });
});
