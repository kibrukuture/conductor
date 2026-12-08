import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleMcpMessage } from "#src/app/mcp.ts";
import {
  FakeRuntime,
  type McpToolClient,
  materializeManifest,
  T3CodeAdapter,
  type WorkspaceManifest,
} from "#src/runtime/runtime.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";
import { makeCtx, toolResultOf, rejectionOf, jsonRecord, textIn } from "#test/helpers.ts";

function base(): string {
  return mkdtempSync(join(tmpdir(), "conductor-manifest-"));
}

const MANIFEST: WorkspaceManifest = {
  rootPath: "run-1",
  files: ["src/a.ts", "docs/b.md"],
  env: { CI: "1" },
  mounts: [{ source: "/tmp/cache", target: "cache" }],
};

describe("materializeManifest", () => {
  test("creates the root and the file directories", () => {
    const dir = base();
    const real = realpathSync(dir);
    const resolved = materializeManifest(MANIFEST, dir);
    expect(resolved.rootPath).toBe(join(real, "run-1"));
    expect(existsSync(join(real, "run-1", "src"))).toBe(true);
    expect(existsSync(join(real, "run-1", "docs"))).toBe(true);
    expect(resolved.env).toEqual({ CI: "1" });
  });

  test("an absolute root inside the base is fine", () => {
    const dir = base();
    const real = realpathSync(dir);
    expect(materializeManifest({ rootPath: join(dir, "inside") }, dir).rootPath).toBe(join(real, "inside"));
  });

  test("a root outside the base is refused", () => {
    const dir = base();
    expect(() => materializeManifest({ rootPath: "../outside" }, dir)).toThrow(ConductorError);
    expect(() => materializeManifest({ rootPath: "/etc" }, dir)).toThrow(/policy_denied|escapes/);
  });

  test("a file outside the base is refused", () => {
    const dir = base();
    expect(() => materializeManifest({ rootPath: "run", files: ["../../escape.ts"] }, dir)).toThrow(/escapes/);
    expect(() => materializeManifest({ rootPath: "run", mounts: [{ source: "/x", target: "../../y" }] }, dir)).toThrow(
      /escapes/,
    );
  });
});

describe("adapter dispatch", () => {
  test("the fake records exactly the manifest it was given", async () => {
    const runtime = new FakeRuntime();
    runtime.addSession("rt-1", "ws");
    const dispatch = runtime.dispatch?.bind(runtime);
    if (!dispatch) throw new Error("runtime has no dispatch");
    const result = await dispatch(MANIFEST, "rt-1");
    expect(runtime.manifests).toEqual([MANIFEST]);
    expect(result).toEqual({ rootPath: "run-1", sessionId: "rt-1" });
  });

  test("the T3 adapter maps a manifest to the thread workspace", async () => {
    const client: McpToolClient = {
      async callTool(name) {
        await Promise.resolve();
        if (name === "t3_thread_read") {
          return { thread: { threadId: "th_1", worktreePath: "/tmp/thread-wt", status: "idle" }, items: [] };
        }
        return {};
      },
    };
    const adapter = new T3CodeAdapter(client);
    const dispatch = adapter.dispatch.bind(adapter);
    expect(await dispatch({ rootPath: "/tmp/thread-wt/sub" }, "th_1")).toEqual({
      rootPath: "/tmp/thread-wt",
      sessionId: "th_1",
    });
    const failure = await rejectionOf(dispatch({ rootPath: "/etc" }, "th_1"));
    expect(failure).toBeInstanceOf(ConductorError);
  });
});

describe("MCP visibility", () => {
  test("the manifest tool materializes under the workspace", async () => {
    const ctx = makeCtx();
    const response = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "conductor_manifest_materialize",
        arguments: { sessionId: ctx.sessionId, rootPath: "run-x", files: ["a/b.txt"] },
      },
    });
    const result = toolResultOf(response?.result);
    expect(result.isError).toBe(false);
    const manifest = jsonRecord(mustExist(result.content[0], "result.content[0]").text);
    expect(textIn(manifest, "rootPath")).toBe(join(realpathSync(ctx.root), "run-x"));
    expect(existsSync(join(realpathSync(ctx.root), "run-x", "a"))).toBe(true);
  });
});
