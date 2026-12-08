/**
 * Live smoke: a T3 thread launched with full access must do a file write with
 * no approval prompt. Costs one agent turn.
 *
 *   conductor t3 login --url http://127.0.0.1:3773/mcp   # consent: Full access
 *   bun run bench/live-full-access.ts
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { configuredModel } from "#src/app/configured-model.ts";
import { McpHttpClient } from "#src/app/mcp-http.ts";
import { OAuthClient } from "#src/runtime/oauth.ts";
import { decodeT3Thread } from "#src/runtime/payloads.ts";
import { T3CodeAdapter } from "#src/runtime/runtime.ts";
import { sleep } from "#src/shared/core.ts";

const MCP_URL = process.env["T3_MCP_URL"] ?? "http://127.0.0.1:3773/mcp";
const PROJECT_ID = process.env["T3_PROJECT_ID"] ?? "48cf90b3-76b9-48b8-9f4c-fe1f6e7b1742";

const client = new McpHttpClient({ url: MCP_URL, oauth: new OAuthClient(MCP_URL) });
const adapter = new T3CodeAdapter(client, {
  projectId: PROJECT_ID,
  runtimeMode: "full-access",
  workspaceStrategy: { type: "root" },
  modelSelection: {
    provider: process.env["T3_PROVIDER"] ?? "opencode",
    model: process.env["T3_MODEL"] ?? configuredModel("execute"),
  },
});

const started = Date.now();
const handle = await adapter.sendPrompt(
  "",
  "Create the file conductor-smoke.txt in the workspace root containing exactly: full access works",
  { idempotencyKey: `smoke-${started}` },
);
const threadId = handle.sessionId;
console.log("thread:", threadId);

let approvalsSeen = 0;
let outcome = "timeout";
while (Date.now() - started < 5 * 60_000) {
  const events = await adapter.poll();
  for (const event of events) {
    if (event.payload["sessionId"] !== threadId) continue;
    if (event.type === "question_asked") approvalsSeen++;
    if (event.type === "turn_completed") outcome = "completed";
    if (event.type === "run_failed") outcome = "failed";
  }
  if (outcome !== "timeout") break;
  await sleep(2000);
}

const session = await adapter.getSession(threadId);
const raw = decodeT3Thread(session.raw) ?? {};
const root = raw.worktreePath ?? process.cwd();
const file = join(root, "conductor-smoke.txt");
const content = existsSync(file) ? readFileSync(file, "utf8").trim() : "(isMissing)";
console.log("outcome:", outcome, "| approval events:", approvalsSeen, "| pending:", raw.pendingRequestCount ?? 0);
console.log("file:", JSON.stringify(content));
rmSync(file, { force: true });

if (outcome !== "completed" || approvalsSeen > 0 || content !== "full access works") {
  console.error("full-access smoke failed");
  process.exit(1);
}
console.log("full-access smoke OK: file written with no approval prompt");
