import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isReadingTool } from "#src/runtime/toolbox/reading-tool.ts";
import { openToolGate, type ToolTarget } from "#src/runtime/toolbox/tool-gate.ts";
import { openToolLink } from "#src/runtime/toolbox/tool-link.ts";
import { toolTitle } from "#src/runtime/toolbox/tool-source.ts";
import { type OwnerAnswer, Toolbox, type ToolRequest } from "#src/runtime/toolbox/toolbox.ts";
import { parseJson } from "#src/shared/core.ts";
import { rejectionOf } from "#test/checked-reads.ts";
import { deleteToolDirs, mailSource, testToolbox } from "#test/tool-fixture.ts";

afterEach(deleteToolDirs);

const { signal } = new AbortController();

function answerWith(toolbox: Toolbox, answer: OwnerAnswer): ToolRequest[] {
  const requests: ToolRequest[] = [];
  toolbox.connectOwner(
    (request) => {
      requests.push(request);
      return Promise.resolve(answer);
    },
    () => undefined,
  );
  return requests;
}

describe("the toolbox", () => {
  test("a service is kept without its key in any file", async () => {
    const { toolbox, dir, secrets } = testToolbox();
    await toolbox.add([mailSource]);
    expect(toolbox.list()).toMatchObject([{ name: "mail", place: "mcp.mail.test", state: "ready", isOn: true }]);
    for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name), "utf8")).not.toContain("very-secret");
    expect(statSync(join(dir, "list.json")).mode % 0o1000).toBe(0o600);
    expect(secrets.values.get("connection:mail")).toContain("very-secret");
    await toolbox.remove("mail");
    expect(toolbox.list()).toEqual([]);
    expect(secrets.values.size).toBe(0);
    expect(existsSync(join(dir, "mail.tools.json"))).toBe(false);
  });

  test("looking runs by itself; acting needs the owner's yes", async () => {
    const { toolbox, calls } = testToolbox();
    await toolbox.add([mailSource]);
    // Nobody is there to say yes yet.
    expect(String(await rejectionOf(toolbox.use("mail.mail_send", {}, signal)))).toContain("said no");
    const requests = answerWith(toolbox, "no");
    await toolbox.use("mail.mail_search", { words: "rent" }, signal);
    expect(requests).toEqual([]);
    expect(String(await rejectionOf(toolbox.use("mail.mail_send", { to: "a@b.c" }, signal)))).toContain("said no");
    expect(requests).toEqual([{ source: "mail", tool: "mail_send", input: { to: "a@b.c" } }]);
    expect(calls.map(({ tool }) => tool)).toEqual(["mail_search"]);
  });

  test("a yes for good is remembered for that tool, and can be taken back", async () => {
    const { toolbox, calls, store } = testToolbox();
    await toolbox.add([mailSource]);
    const requests = answerWith(toolbox, "tool");
    await toolbox.use("mail.mail_send", {}, signal);
    await toolbox.use("mail.mail_send", {}, signal);
    expect(requests).toHaveLength(1);
    expect(calls).toHaveLength(2);
    const laterToolbox = new Toolbox({ store, openPage: () => undefined });
    expect(laterToolbox.list()[0]?.freeTools).toEqual(["mail_send"]);
    toolbox.setFree("mail", "mail_send", false);
    await toolbox.use("mail.mail_send", {}, signal);
    expect(requests).toHaveLength(2);
  });

  test("a service that is off, locked or silent offers no tools and says why", async () => {
    const { toolbox } = testToolbox();
    const { connection } = mailSource;
    await toolbox.add([mailSource, { name: "locked", connection }, { name: "broken", connection }]);
    expect(toolbox.list().map(({ state, detail }) => [state, detail])).toEqual([
      ["ready", ""],
      ["sign-in", ""],
      ["failed", "nobody is there: broken.test"],
    ]);
    toolbox.setOn("mail", false);
    expect(toolbox.usableTools()).toEqual([]);
    expect(String(await rejectionOf(toolbox.use("mail.mail_search", {}, signal)))).toContain("turned mail off");
    expect(String(await rejectionOf(toolbox.use("other.thing", {}, signal)))).toContain("no tool");
  });

  test("one connection serves many uses, and closing ends it", async () => {
    const { toolbox, openCount } = testToolbox();
    await toolbox.add([mailSource]);
    await Promise.all([1, 2, 3].map(() => toolbox.use("mail.mail_search", {}, signal)));
    expect(openCount()).toBe(1);
    await toolbox.close();
  });

  test("tools are found by what they do", async () => {
    const { toolbox } = testToolbox();
    await toolbox.add([mailSource]);
    expect(toolbox.find("send an email message").map(({ id }) => id)[0]).toBe("mail.mail_send");
    expect(toolbox.find("mail_search")).toHaveLength(1);
    expect(toolbox.find("weather")).toEqual([]);
    expect(toolbox.find("", "mail")).toHaveLength(2);
  });
});

test("a program gets its own key and nothing else of the owner's environment", async () => {
  const { store } = testToolbox();
  const command = [process.execPath, join(import.meta.dir, "fixtures", "tool-program.ts")];
  await store.saveConnection("words", { kind: "program", command, env: { WORD_KEY: "open" } });
  const link = await openToolLink(store, "words");
  try {
    expect(await link.tools()).toMatchObject([{ name: "list_words", isReading: true }]);
    const [part] = (await link.call("list_words", {}, signal)).parts;
    const { WORD_KEY, ...others } = z
      .record(z.string(), z.string())
      .parse(parseJson(part?.type === "text" ? part.text : ""));
    expect(WORD_KEY).toBe("open");
    const harmless = ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER", "__CF_USER_TEXT_ENCODING"];
    expect(Object.keys(others).filter((name) => !harmless.includes(name))).toEqual([]);
  } finally {
    await link.close();
  }
  expect(link.isOpen()).toBe(false);
});

const replySchema = z.object({
  result: z.object({
    content: z.array(z.object({ text: z.string() })).optional(),
    isError: z.boolean().optional(),
    tools: z.array(z.object({ name: z.string(), description: z.string() })).optional(),
  }),
});

async function askGate(
  target: ToolTarget,
  method: string,
  params: Readonly<Record<string, unknown>>,
  token = target.token,
): Promise<Response> {
  return fetch(target.url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

test("the agent's door shows two tools and no key, and only opens for this run's word", async () => {
  const { toolbox } = testToolbox();
  await toolbox.add([mailSource]);
  const gate = openToolGate(toolbox);
  const ask = async (method: string, params: Readonly<Record<string, unknown>>) =>
    replySchema.parse(await (await askGate(gate.target, method, params)).json()).result;
  try {
    expect((await askGate(gate.target, "tools/list", {}, "guess")).status).toBe(401);
    const { tools = [] } = await ask("tools/list", {});
    expect(tools.map(({ name }) => name)).toEqual(["find", "use"]);
    expect(tools[0]?.description).toContain("mail.mail_send");
    const found = await ask("tools/call", { name: "find", arguments: { query: "send" } });
    expect(found.content?.[0]?.text).toContain("The owner is asked before it runs");
    const used = await ask("tools/call", { name: "use", arguments: { tool: "mail.mail_search", input: {} } });
    expect(used.content?.[0]?.text).toBe("mail_search done");
    const refused = await ask("tools/call", { name: "use", arguments: { tool: "mail.mail_send", input: {} } });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify([tools, found, used, refused])).not.toContain("very-secret");
  } finally {
    gate.close();
  }
});

test("what only looks is told from what acts by the service's word or the name", () => {
  const isReading = (name: string, isReadOnly?: boolean) => isReadingTool({ name, isReadOnly });
  expect(["gmail_search", "list_branches", "getUser", "read_url"].filter((name) => !isReading(name))).toEqual([]);
  expect(["gmail_send", "get_or_create", "listAndDelete", "haptics", "call"].filter((name) => isReading(name))).toEqual(
    [],
  );
  expect(isReading("search_things", false)).toBe(false);
  expect(isReading("odd_name", true)).toBe(true);
  expect(toolTitle("slack", "slack_search_public")).toBe("search public");
});
