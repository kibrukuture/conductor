import { expect, test } from "bun:test";
import { readDocument, readSourceText } from "#src/runtime/toolbox/source-text.ts";
import type { Connection } from "#src/runtime/toolbox/tool-source.ts";

const read = (text: string, env = {}) => readSourceText(text, env);
const web = (url: string, headers: Record<string, string> = {}): Connection => ({ kind: "web", url, headers });
const program = (command: string[], env: Record<string, string> = {}): Connection => ({
  kind: "program",
  command,
  env,
});

test("an address, with or without a name, becomes a service named after its host", () => {
  expect(read("https://mcp.linear.app/mcp")).toEqual([
    { name: "linear", connection: web("https://mcp.linear.app/mcp") },
  ]);
  expect(read("my-notes https://notes.test/mcp")[0]?.name).toBe("my-notes");
});

test("a command is named after its package, and its keys stay apart from it", () => {
  expect(read("npx -y @playwright/mcp@latest")).toEqual([
    { name: "playwright", connection: program(["npx", "-y", "@playwright/mcp@latest"]) },
  ]);
  expect(read("API_KEY='a b' npx mcp-server-stripe --live")).toEqual([
    { name: "stripe", connection: program(["npx", "mcp-server-stripe", "--live"], { API_KEY: "a b" }) },
  ]);
  expect(read("node /home/me/phone-mcp/dist/index.js")[0]?.name).toBe("phone");
});

test("the command a page gives for another agent works here", () => {
  expect(read('claude mcp add --transport http hub https://hub.test/mcp --header "Authorization: Bearer x y"')).toEqual(
    [{ name: "hub", connection: web("https://hub.test/mcp", { Authorization: "Bearer x y" }) }],
  );
  expect(read("claude mcp add files -e KEY=1 -- npx -y files-mcp -e keep")).toEqual([
    { name: "files", connection: program(["npx", "-y", "files-mcp", "-e", "keep"], { KEY: "1" }) },
  ]);
});

test("JSON from any page is read, whole or cut out of its file", () => {
  const entry = { command: "npx", args: ["-y", "a-mcp"], env: { KEY: `\${SECRET}` } };
  const wanted = [{ name: "a-tool", connection: program(["npx", "-y", "a-mcp"], { KEY: "s3" }) }];
  for (const text of [
    JSON.stringify({ mcpServers: { "A tool": entry } }),
    JSON.stringify({ servers: { "A tool": entry } }),
    JSON.stringify({ "A tool": entry }),
    JSON.stringify({ "A tool": entry }).slice(1, -1),
  ]) {
    expect(read(text, { SECRET: "s3" })).toEqual(wanted);
  }
  expect(() => read(JSON.stringify({ x: entry }))).toThrow("SECRET is not set");
});

test("OpenCode's own file is read in its old and its new form, without what is switched off", () => {
  const document = {
    model: "a/b",
    mcp: {
      old: { type: "remote", url: "https://old.test/mcp", enabled: true },
      gone: { type: "local", command: ["gone"], enabled: false },
      servers: { new: { type: "local", command: ["new-mcp", "run"] } },
    },
  };
  expect(readDocument(document, {}).map(({ name }) => name)).toEqual(["new", "old"]);
});

test("an address without encryption is refused unless it is on this machine", () => {
  expect(() => read("http://far.test/mcp")).toThrow("https://");
  expect(read("http://localhost:3000/mcp")).toHaveLength(1);
  expect(() => read("{ broken")).toThrow("not complete");
  expect(() => read("{}")).toThrow("No tools");
});
