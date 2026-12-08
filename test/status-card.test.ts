import { afterEach, describe, expect, test } from "bun:test";
import { startHttpServer } from "#src/app/http.ts";
import { audit } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import { jsonRecord, makeCtx } from "#test/helpers.ts";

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
