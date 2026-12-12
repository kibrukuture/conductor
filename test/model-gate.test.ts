import { afterEach, expect, test } from "bun:test";
import { openModelGate } from "#src/runtime/program/model-gate.ts";

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** A stand-in for the model service that answers with what it was sent. */
function openService(key: string | null) {
  const seen: { readonly headers: Headers; readonly body: string; readonly path: string }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname: path } = new URL(request.url);
      seen.push({ headers: request.headers, body: await request.text(), path });
      if (seen.at(-1)?.body === "move") return Response.redirect("https://example.com/", 307);
      async function* words() {
        yield "data: one\n\n";
        await Bun.sleep(5);
        yield "data: two\n\n";
      }
      return new Response(words(), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const gate = openModelGate({
    targetUrl: `http://127.0.0.1:${server.port}/v1/chat/completions`,
    readKey: () => Promise.resolve(key),
  });
  closers.push(
    () => void server.stop(true),
    () => gate.close(),
  );
  const target = gate.targetFor("ses_1");
  const ask = (body: string, path = "/chat/completions", apiKey = target.apiKey) =>
    fetch(`${target.baseUrl}${path}`, {
      method: "POST",
      body,
      redirect: "manual",
      headers: { authorization: `Bearer ${apiKey}`, "x-other": "1" },
    });
  return { seen, target, ask };
}

test("the key is added behind the door and never given to the caller", async () => {
  const { seen, target, ask } = openService("the-owner-key");
  const reply = await ask('{"model":"m"}');
  expect(await reply.text()).toBe("data: one\n\ndata: two\n\n");
  expect(reply.headers.get("content-type")).toContain("text/event-stream");
  expect(JSON.stringify(target)).not.toContain("the-owner-key");
  expect(JSON.stringify([...reply.headers])).not.toContain("the-owner-key");
  const [sent] = seen;
  expect(sent).toMatchObject({ body: '{"model":"m"}', path: "/v1/chat/completions" });
  expect(sent?.headers.get("authorization")).toBe("Bearer the-owner-key");
  expect(sent?.headers.get("x-opencode-session")).toBe("ses_1");
  expect(sent?.headers.get("user-agent")).toStartWith("conductor/");
  expect(sent?.headers.get("x-other")).toBeNull();
});

test("strangers, other addresses and a missing key are refused, and a redirect is not followed", async () => {
  const { seen, ask } = openService("the-owner-key");
  expect((await ask("{}", "/chat/completions", "guess")).status).toBe(401);
  expect((await ask("{}", "/../usage")).status).toBe(404);
  expect(seen).toHaveLength(0);
  expect((await ask("move")).status).toBe(307);
  const closed = openService(null);
  const reply = await closed.ask("{}");
  expect(reply.status).toBe(400);
  expect(await reply.text()).toContain("conduct key");
  expect(closed.seen).toHaveLength(0);
});
