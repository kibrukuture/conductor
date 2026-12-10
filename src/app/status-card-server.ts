import { readFileSync } from "node:fs";
import type { Server, ServerWebSocket } from "bun";
import { runBoardAction } from "#src/app/board-actions.ts";
import { body, errorResponse, json } from "#src/app/http-support.ts";
import { statusSnapshot } from "#src/app/status-card.ts";
import type { Conductor } from "#src/engine/service.ts";
import { subscribeStatus } from "#src/shared/status-bus.ts";

const PAGE = readFileSync(new URL("./status-card.html", import.meta.url), "utf8");
const BOARD_TOKEN = crypto.randomUUID().replace(/-/g, "");

export interface StatusBoard {
  readonly websocket: {
    readonly idleTimeout: number;
    readonly sendPings: boolean;
    open(ws: ServerWebSocket<unknown>): void;
    close(ws: ServerWebSocket<unknown>): void;
    message(ws: ServerWebSocket<unknown>, message: string | Buffer): void;
  };
}

/**
 * One board per daemon: its own clients, its own coalesced broadcast. A push
 * on the shared audit bus never crosses between conductors or servers.
 */
export function statusBoard(conductor: Conductor): StatusBoard {
  const clients = new Set<ServerWebSocket<unknown>>();
  let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  subscribeStatus(() => {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      if (clients.size === 0) return;
      const payload = JSON.stringify(statusSnapshot(conductor));
      for (const client of clients) {
        try {
          client.send(payload);
        } catch {
          clients.delete(client);
        }
      }
    }, 100);
  });
  return {
    websocket: {
      idleTimeout: 0,
      sendPings: true,
      open(ws: ServerWebSocket<unknown>) {
        clients.add(ws);
        try {
          ws.send(JSON.stringify(statusSnapshot(conductor)));
        } catch {
          clients.delete(ws);
        }
      },
      close(ws: ServerWebSocket<unknown>) {
        clients.delete(ws);
      },
      message(ws: ServerWebSocket<unknown>, message: string | Buffer) {
        if (String(message) !== "refresh") return;
        try {
          ws.send(JSON.stringify(statusSnapshot(conductor)));
        } catch {
          clients.delete(ws);
        }
      },
    },
  };
}

export async function serveStatusCard(
  conductor: Conductor,
  request: Request,
  server?: Server<unknown>,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const name = url.pathname.replace(/^\/+/, "");
  if (name === "status-card" || name === "status-card/") {
    return new Response(PAGE.replace("__BOARD_TOKEN__", BOARD_TOKEN), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (name === "status-card.ws") {
    if (!server) return new Response("websocket upgrade unavailable", { status: 500 });
    const isOpen = server.upgrade(request, { data: {} });
    return isOpen ? undefined : new Response("websocket upgrade failed", { status: 400 });
  }
  if (name === "status-card.json") {
    return json(statusSnapshot(conductor));
  }
  if (name.startsWith("status-card/actions/")) {
    if (request.method !== "POST") return json({ ok: false, error: "POST required" }, 405);
    if (request.headers.get("x-conductor-board") !== BOARD_TOKEN) {
      return json({ ok: false, error: "board token required" }, 403);
    }
    const parts = name.split("/");
    const action = parts[2];
    const planId = parts[3];
    if (
      !action ||
      !planId ||
      (action !== "pause" && action !== "resume" && action !== "retire" && action !== "priority")
    ) {
      return json({ ok: false, error: "unknown board action" }, 404);
    }
    try {
      const outcome = runBoardAction({
        conductor,
        planId,
        action,
        body: await body(request),
      });
      return json({ ok: true, result: outcome });
    } catch (error) {
      return errorResponse(error);
    }
  }
  return undefined;
}
