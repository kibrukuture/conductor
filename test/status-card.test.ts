import { describe, expect, test } from "bun:test";
import { createHttpHandler } from "#src/app/http.ts";
import { audit } from "#src/engine/domain.ts";
import { isRecord } from "#src/shared/core.ts";
import { jsonRecord, makeCtx } from "#test/helpers.ts";

const ORIGIN = "http://127.0.0.1:7717";

interface Chunk {
  readonly done: boolean;
  readonly value?: Uint8Array;
}

interface ChunkReader {
  read(): Promise<Chunk>;
  cancel(reason?: unknown): Promise<void>;
}

function readerOf(response: Response, context: string): ChunkReader {
  const body = response.body;
  if (!body) throw new Error(`${context} has no body`);
  const reader: ChunkReader = body.getReader();
  return reader;
}

async function readUntil(
  reader: ChunkReader,
  decoder: TextDecoder,
  needle: string,
  timeoutMs: number,
): Promise<string> {
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), Bun.sleep(Math.max(1, deadline - Date.now())).then(() => null)]);
    if (!chunk || chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    if (buffer.includes(needle)) return buffer;
  }
  return buffer;
}

describe("status card", () => {
  test("the daemon serves the page and the JSON snapshot without a token", async () => {
    const ctx = makeCtx({ attach: true });
    const handler = createHttpHandler(ctx.conductor, "secret");

    const feed = await handler(new Request(`${ORIGIN}/status-card.json`));
    expect(feed.status).toBe(200);
    const body = jsonRecord(await feed.text());
    expect(Array.isArray(body["plans"])).toBe(true);
    expect(typeof body["counts"]).toBe("object");
    expect(Array.isArray(body["blockers"])).toBe(true);
    expect(Array.isArray(body["errors"])).toBe(true);
    const daemon = body["daemon"];
    expect(isRecord(daemon) && typeof daemon["state"] === "string").toBe(true);

    const page = await handler(new Request(`${ORIGIN}/status-card`));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Conductor");
    expect(html).toContain("status-card.events");
  });

  test("a state change is pushed to the open stream without polling", async () => {
    const ctx = makeCtx({ attach: true });
    const handler = createHttpHandler(ctx.conductor, "secret");
    const response = await handler(new Request(`${ORIGIN}/status-card.events`));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = readerOf(response, "event stream");
    const decoder = new TextDecoder();
    const initial = await readUntil(reader, decoder, '"counts"', 1_000);
    expect(initial).toContain("data:");

    audit(ctx.db, Date.now(), "system", "status.test_changed", "plan", "proof");
    const pushed = await readUntil(reader, decoder, "status.test_changed", 1_500);
    expect(pushed).toContain("status.test_changed");
    await reader.cancel();
  });

  test("the card exemption does not open the rest of the API", async () => {
    const ctx = makeCtx({ attach: true });
    const handler = createHttpHandler(ctx.conductor, "secret");
    const guarded = await handler(new Request(`${ORIGIN}/status`));
    expect(guarded.status).toBe(401);
  });
});
