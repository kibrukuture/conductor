import { afterEach, describe, expect, test } from "bun:test";
import { startHttpServer } from "#src/app/http.ts";
import { recordFinishDetails, recordFinishWaiting } from "#src/capabilities/plans/adapters/finish-record.ts";
import { audit, setPlanFinishStatus } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import { jsonRecord } from "#test/checked-reads.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

function nextMessage(socket: WebSocket, predicate: (text: string) => boolean, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener("message", onMessage);
      reject(new Error("websocket message timeout"));
    }, timeoutMs);
    const onMessage = (event: MessageEvent) => {
      const text = String(event.data);
      if (!predicate(text)) return;
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      resolve(text);
    };
    socket.addEventListener("message", onMessage);
  });
}

function daemonServer(conductor: Conductor): ReturnType<typeof startHttpServer> {
  const server = startHttpServer(conductor, { token: "secret", port: 0 });
  servers.push(server);
  return server;
}

async function openSocket(server: ReturnType<typeof startHttpServer>): Promise<{ socket: WebSocket; first: string }> {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/status-card.ws`);
  const first = nextMessage(socket, () => true, 5_000);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error("websocket open failed"));
  });
  return { socket, first: await first };
}

const servers: ReturnType<typeof startHttpServer>[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
});

describe("status card", () => {
  test("the card JSON carries the finish row on the wire", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "finish row",
      goal: "render the finish",
      steps: [
        {
          key: "s1",
          title: "first",
          description: "do the work",
          acceptance: [{ kind: "command", command: "true" }],
        },
      ],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    const now = ctx.clock.now();
    expect(setPlanFinishStatus(ctx.db, plan.id, "pending", now)).toBe(true);
    recordFinishWaiting(ctx.db, plan.id, { number: 7, url: "https://example/7", headSha: "head-7" }, now, {
      status: "pending",
      runUrl: "https://ci/7",
      startedAt: now - 60_000,
    });
    recordFinishDetails(ctx.db, plan.id, { nextRetryAt: now + 30_000 }, now);
    expect(setPlanFinishStatus(ctx.db, plan.id, "waiting", now)).toBe(true);

    const server = daemonServer(ctx.conductor);
    const feed = await fetch(`http://127.0.0.1:${server.port}/status-card.json`);
    const text = await feed.text();
    expect(text).toContain('"finishStatus":"waiting"');
    expect(text).toContain('"finishDetail":"PR #7, gate pending since ');
    expect(text).toContain(`"finishNextRetryAt":${now + 30_000}`);
    const page = await fetch(`http://127.0.0.1:${server.port}/status-card`);
    expect(await page.text()).toContain("Finish stages");
  });

  test("the daemon serves the page and the JSON snapshot without a token", async () => {
    const ctx = makeCtx({ attach: true });
    const server = daemonServer(ctx.conductor);

    const feed = await fetch(`http://127.0.0.1:${server.port}/status-card.json`);
    expect(feed.status).toBe(200);
    const body = jsonRecord(await feed.text());
    expect(Array.isArray(body["plans"])).toBe(true);
    expect(typeof body["counts"]).toBe("object");
    expect(Array.isArray(body["blockers"])).toBe(true);
    expect(Array.isArray(body["errors"])).toBe(true);

    const page = await fetch(`http://127.0.0.1:${server.port}/status-card`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Conductor");
    expect(html).toContain("status-card.ws");
    expect(html).toContain("Drafts");
    expect(html).toContain("board-token");
  });

  test("the board actions are token guarded and delete needs the typed title", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "board action plan",
      goal: "act",
      steps: [{ key: "s", title: "s", description: "s", acceptance: [] }],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    const server = daemonServer(ctx.conductor);
    const page = await fetch(`http://127.0.0.1:${server.port}/status-card`);
    const html = await page.text();
    const token = /name="board-token" content="([^"]+)"/.exec(html)?.[1] ?? "";
    expect(token.length).toBeGreaterThan(10);

    const unguarded = await fetch(`http://127.0.0.1:${server.port}/status-card/actions/pause/${plan.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(unguarded.status).toBe(403);

    const pause = await fetch(`http://127.0.0.1:${server.port}/status-card/actions/pause/${plan.id}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-conductor-board": token },
      body: "{}",
    });
    expect(pause.status).toBe(200);

    const wrongTitle = await fetch(`http://127.0.0.1:${server.port}/status-card/actions/retire/${plan.id}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-conductor-board": token },
      body: JSON.stringify({ confirmTitle: "wrong" }),
    });
    expect(wrongTitle.status).toBe(400);

    const rightTitle = await fetch(`http://127.0.0.1:${server.port}/status-card/actions/retire/${plan.id}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-conductor-board": token },
      body: JSON.stringify({ confirmTitle: "board action plan" }),
    });
    expect(rightTitle.status).toBe(200);
  });

  test("a state change is pushed over the websocket", async () => {
    const ctx = makeCtx({ attach: true });
    const server = daemonServer(ctx.conductor);
    const opened = await openSocket(server);
    const initial = jsonRecord(opened.first);
    expect(initial["daemon"]).toBeDefined();
    expect(initial["counts"]).toBeDefined();

    const pushed = nextMessage(opened.socket, (text) => text.includes("status.test_changed"), 5_000);
    audit(ctx.db, Date.now(), "system", "status.test_changed", "plan", "proof");
    expect(await pushed).toContain("status.test_changed");
    opened.socket.close();
  });

  test("the card exemption does not open the rest of the API", async () => {
    const ctx = makeCtx({ attach: true });
    const server = daemonServer(ctx.conductor);
    const guarded = await fetch(`http://127.0.0.1:${server.port}/status`);
    expect(guarded.status).toBe(401);
  });
});
