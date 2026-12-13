import { afterAll, afterEach, expect, test } from "bun:test";
import { z } from "zod";
import { openToolLink, SignInNeededError, signInTo } from "#src/runtime/toolbox/tool-link.ts";
import { rejectionOf } from "#test/checked-reads.ts";
import { deleteToolDirs, testToolbox } from "#test/tool-fixture.ts";

afterEach(deleteToolDirs);

const { signal } = new AbortController();
let acceptedToken = "first-token";
let refreshCount = 0;

const factsSchema = z.record(z.string(), z.json());
const callSchema = z.object({ id: z.number().optional(), method: z.string(), params: factsSchema.optional() });

/** A service with a sign-in page, with every address the protocol asks for. */
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const { pathname, origin } = new URL(request.url);
    if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    }
    if (pathname.startsWith("/.well-known/")) {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/agree`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (pathname === "/register") {
      const facts = factsSchema.parse(await request.json());
      return Response.json({ ...facts, client_id: "conductor-1" }, { status: 201 });
    }
    if (pathname === "/token") {
      const form = new URLSearchParams(await request.text());
      if (form.get("grant_type") === "refresh_token") refreshCount += 1;
      else if (form.get("code") !== "agreed") return Response.json({ error: "invalid_grant" }, { status: 400 });
      const token = { access_token: acceptedToken, token_type: "Bearer", refresh_token: "again", expires_in: 3600 };
      return Response.json(token);
    }
    if (request.headers.get("authorization") !== `Bearer ${acceptedToken}`) {
      const place = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
      return new Response("", { status: 401, headers: { "www-authenticate": place } });
    }
    if (request.method !== "POST") return new Response("", { status: 405 });
    const call = callSchema.parse(await request.json());
    if (call.id === undefined) return new Response(null, { status: 202 });
    const facts = { capabilities: { tools: {} }, serverInfo: { name: "locked", version: "1" } };
    const result =
      call.method === "initialize" ? { ...facts, protocolVersion: call.params?.["protocolVersion"] } : { tools: [] };
    return Response.json({ jsonrpc: "2.0", id: call.id, result });
  },
});

afterAll(() => server.stop(true));

/** The owner's browser: it goes to the page, agrees, and is sent back. */
function browserThat(answer: Readonly<Record<string, string>>) {
  return (url: URL): void => {
    const returnUrl = new URL(url.searchParams.get("redirect_uri") ?? "");
    const values = { state: url.searchParams.get("state") ?? "", ...answer };
    for (const [key, value] of Object.entries(values)) returnUrl.searchParams.set(key, value);
    void fetch(returnUrl);
  };
}

async function lockedStore() {
  const { store, secrets } = testToolbox();
  await store.saveConnection("locked", { kind: "web", url: `${server.url.origin}/mcp`, headers: {} });
  return { store, secrets };
}

test("the owner signs in once in the browser, and later connections renew it by themselves", async () => {
  const { store, secrets } = await lockedStore();
  expect(await rejectionOf(openToolLink(store, "locked"))).toBeInstanceOf(SignInNeededError);
  await signInTo(store, "locked", browserThat({ code: "agreed" }), signal);
  expect(secrets.values.get("sign-in:locked")).toContain("first-token");
  const link = await openToolLink(store, "locked");
  expect(await link.tools()).toEqual([]);
  await link.close();
  acceptedToken = "second-token";
  const laterLink = await openToolLink(store, "locked");
  await laterLink.close();
  expect(refreshCount).toBe(1);
  expect(secrets.values.get("sign-in:locked")).toContain("second-token");
});

test("a no on the page, or a forged way back, gives no access", async () => {
  const { store } = await lockedStore();
  const refusal = await rejectionOf(signInTo(store, "locked", browserThat({ error: "access_denied" }), signal));
  expect(String(refusal)).toContain("access_denied");
  const stopping = new AbortController();
  const forged = (url: URL): void => {
    browserThat({ code: "agreed", state: "made-up" })(url);
    setTimeout(() => stopping.abort(), 200);
  };
  expect(String(await rejectionOf(signInTo(store, "locked", forged, stopping.signal)))).toContain("stopped");
  expect(await rejectionOf(openToolLink(store, "locked"))).toBeInstanceOf(SignInNeededError);
});
