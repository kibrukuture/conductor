/**
 * A day-long campaign: one T3 chat, planned and executed in batches until the
 * goal is met, the deadline passes, or the plan budget is spent.
 *
 *   bun run bench/campaign-day.ts --hours 24 --max-plans 12
 *
 * State is durable in .conductor/campaign.db, so a restart resumes.
 * Check it with: conductor campaign status --db .conductor/campaign.db
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { configuredModel } from "#src/app/configured-model.ts";
import { McpHttpClient } from "#src/app/mcp-http.ts";
import { getCampaign } from "#src/capabilities/campaigns/index.ts";
import { getPlanSteps, listPlans } from "#src/capabilities/plans/index.ts";
import { getSession } from "#src/capabilities/sessions/index.ts";
import { Conductor, jsonLogger } from "#src/engine/service.ts";
import { OAuthClient } from "#src/runtime/oauth.ts";
import { decodeT3Thread } from "#src/runtime/payloads.ts";
import { T3CodeAdapter } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, row as rowOf, sleep } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

function arg(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? Number(process.argv[index + 1]) : fallback;
}

const MCP_URL = process.env["T3_MCP_URL"] ?? "http://127.0.0.1:3773/mcp";
const PROJECT_ID = process.env["T3_PROJECT_ID"] ?? "48cf90b3-76b9-48b8-9f4c-fe1f6e7b1742";
const hours = arg("hours", 24);
const maxPlans = arg("max-plans", 12);
const GOAL =
  process.env["CAMPAIGN_GOAL"] ??
  [
    "Build Vela, a statically typed, compiled programming language, in a vela/ directory of this workspace.",
    "Syntax: TypeScript-like (let/const, functions with type annotations, interfaces, arrow functions, generics are optional).",
    "Semantics: no JavaScript compatibility, no `any`, no dynamic objects. Rust-like ownership: move semantics, borrows,",
    "no use-after-move, no double move. Compile to C, then build natively with clang -O2 for speed.",
    "Deliverables over time: lexer, parser to AST, type checker, ownership checker, C code generator, a `vela run|build` CLI,",
    "a small prelude, diagnostics with line and column, at least 40 tests, example programs, and a README.",
    "Every step must be verified by a command that really runs (bun test ./vela).",
    "Only declare the campaign complete when `bun test ./vela` passes with at least 40 tests,",
    "vela/examples/ has at least 3 programs that compile and run with correct output, and vela/README.md exists.",
  ].join(" ");

const stamp = Date.now();
const timed = (what: string) => console.log(`[${new Date().toISOString()}] ${what}`);

// One database per campaign lets several campaigns run side by side.
const dbPath = process.env["CAMPAIGN_DB"] ?? join(process.cwd(), ".conductor", "campaign.db");
mkdirSync(dirname(dbPath), { recursive: true });
const db = openDatabase(dbPath);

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

// Resume the same chat when a campaign is already stored, otherwise start one.
let threadId = process.env["T3_THREAD_ID"] ?? "";
const existingThread = rowOf<{ runtime_session_id: string }>(
  db.query("SELECT runtime_session_id FROM sessions ORDER BY created_at DESC LIMIT 1").get(),
);
if (!threadId && existingThread) threadId = existingThread.runtime_session_id;

// A stored chat may have been deleted; fall back to a new one.
if (threadId) {
  try {
    await adapter.getSession(threadId);
  } catch {
    timed(`chat ${threadId} is gone, starting a new one`);
    threadId = "";
  }
}
if (!threadId) {
  const seed = await adapter.sendPrompt("", "Reply with exactly: ready", { idempotencyKey: `seed-${stamp}` });
  threadId = seed.sessionId;
  timed(`started chat ${threadId}`);
  const seedStart = Date.now();
  let seeded = false;
  while (Date.now() - seedStart < 5 * 60_000 && !seeded) {
    for (const event of await adapter.poll()) {
      if (event.payload["sessionId"] !== threadId) continue;
      if (event.type === "turn_completed") seeded = true;
      if (event.type === "run_failed") throw new Error("seed turn failed");
    }
    if (!seeded) await sleep(2000);
  }
  if (!seeded) throw new Error("seed turn timed out");
}
timed(`chat ${threadId}`);

const info = await adapter.getSession(threadId);
const root = decodeT3Thread(info.raw)?.worktreePath ?? process.cwd();
timed(`workspace ${root}`);

const conductor = new Conductor({
  db,
  runtime: adapter,
  ownerId: `campaign-${process.pid}`,
  workspaceRoot: root,
  logger: jsonLogger("info"),
  config: {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true },
    daemon: { ...DEFAULT_CONFIG.daemon, maxConcurrent: 1, staleRunMs: 30 * 60_000, maxRunMs: 6 * 60 * 60_000 },
    prompt: { tokenBudget: 16_000, profile: "auto" },
    budgets: { workspace: { maxTokens: 5_000_000_000, maxMinutes: 100_000, maxAttempts: 5_000, maxConcurrent: 1 } },
    logging: { ...DEFAULT_CONFIG.logging, file: join(process.cwd(), ".conductor", "logs", "campaign.log") },
  },
});
const workspace = mustExist(
  conductor.registerWorkspace({ name: "campaign", rootPath: root }),
  "conductor.registerWorkspace({ name:  campaign , ro",
);
let session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: threadId });
if (session.runtime_session_id !== threadId) {
  // The stored chat was replaced: point the same conductor session at the new one.
  db.query("UPDATE sessions SET runtime_session_id = ?, updated_at = ? WHERE id = ?").run(
    threadId,
    Date.now(),
    session.id,
  );
  session = mustExist(getSession(db, session.id), "getSession(db, session.id)");
}
// A previous campaign process may have died holding its lease. Wait for expiry.
for (let attempt = 0; ; attempt++) {
  try {
    conductor.attachSession(session.id, "campaign");
    break;
  } catch (error) {
    const lease = rowOf<{ expires_at: number }>(
      db.query("SELECT expires_at FROM leases WHERE session_id = ? AND released_at IS NULL").get(session.id),
    );
    if (attempt >= 40 || !lease) throw error;
    const waitMs = Math.min(10_000, Math.max(1000, lease.expires_at - Date.now() + 500));
    timed(`lease held by another process, waiting ${waitMs}ms`);
    await sleep(waitMs);
  }
}

const active = conductor.listCampaigns("active")[0];
const campaign =
  active ??
  conductor.startCampaign({
    workspaceId: workspace.id,
    sessionId: session.id,
    goal: GOAL,
    maxPlans,
    durationMs: hours * 3_600_000,
  });
timed(`campaign ${campaign.id}: ${hours}h, at most ${campaign.max_plans} plans`);

// A previous process may have died mid-run. Recover before driving: expired
// leases, orphaned running runs, stale outbox locks. Without this the loop can
// wait forever on a run it inherited but cannot see.
const recovery = await conductor.recover();
timed(`recovery ${JSON.stringify(recovery)}`);
// Resolve uncertain runs now instead of waiting for the age window.
await conductor.reconcileUncertain(0);

let lastReport = "";
let lastStatusAt = 0;
while (true) {
  const current = mustExist(getCampaign(db, campaign.id), "getCampaign(db, campaign.id)");
  if (current.status !== "active") {
    timed(`campaign ${current.status}: ${current.stop_reason ?? ""}`);
    break;
  }
  try {
    await conductor.tick();
  } catch (error) {
    timed(`tick error: ${String(error)}`);
  }
  const now = Date.now();
  if (now - lastStatusAt >= 60_000) {
    lastStatusAt = now;
    const plans = listPlans(db);
    const done = plans.filter((p) => p.status === "done").length;
    const report = JSON.stringify({
      campaign: current.status,
      plans: plans.length,
      donePlans: done,
      planCount: current.plan_count,
      stepsDone: db.query("SELECT COUNT(*) AS n FROM steps WHERE status = 'done'").get(),
      stepsBlocked: db.query("SELECT COUNT(*) AS n FROM steps WHERE status = 'blocked'").get(),
      lastPlan: current.last_plan_id
        ? getPlanSteps(db, current.last_plan_id)
            .map((s) => `${s.key}:${s.status}`)
            .join(" ")
        : null,
    });
    if (report !== lastReport) {
      lastReport = report;
      timed(report);
    }
  }
  await sleep(5000);
}
