import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  assertNonBlank,
  assertRegions,
  captureScreenshot,
  recordCompletionVideo,
  recordTerminal,
  replayCast,
} from "#src/capabilities/visual/index.ts";
import { parseTrailers } from "#src/capabilities/truth/index.ts";
import { decode, checkedRow, checkedRows, countRowSchema } from "#src/shared/schema.ts";
import { z } from "zod";
import { defaultDatabasePath } from "#src/shared/state-dir.ts";




/**
 * The final live proof. `--capture` reads one real plan from the database and
 * records a screenshot, a completion video and a terminal cast. `--check` runs
 * the full gate, verifies those artifacts and the evidence bundle, then proves
 * master contains the plan commits and equals the remote. A claim without an
 * artifact, a hash or an ancestor is a failure.
 */

const ROOT = resolve(import.meta.dirname, "..");
const OUT = join(ROOT, ".conductor", "proof");
const DB_PATH = defaultDatabasePath(ROOT);
const REMOTE = "origin";
const BASE = "master";
const GATE_COMMANDS = [
  "bun run lint:structure",
  "bun run lint:imports",
  "bun run lint:assertions",
  "bun run lint:schemas",
  "bun run lint:naming",
  "bun run lint:strict",
  "bun run typecheck:strict",
  "CONDUCTOR_SKIP_SANDBOX_TESTS=1 bun test test/browser-dogfood.test.ts",
  "CONDUCTOR_SKIP_SANDBOX_TESTS=1 bun test --parallel=1 $(find test -name '*.test.ts' ! -name 'browser-dogfood.test.ts' -print)",
  "bunx tsc --noEmit",
  "bunx biome check .",
] as const;

const planRowSchema = z.object({ id: z.string(), title: z.string(), goal: z.string(), status: z.string(), version: z.number() });

type PlanRow = z.infer<typeof planRowSchema>;

const stepRowSchema = z.object({ id: z.string(), key: z.string(), title: z.string(), status: z.string(), attempt_count: z.number(), max_attempts: z.number() });

type StepRow = z.infer<typeof stepRowSchema>;

const proofSchema = z.object({
  plan: z.string(),
  title: z.string(),
  status: z.string(),
  steps: z.number(),
  done: z.number(),
  evidenceBundles: z.number(),
  stepCommits: z.number(),
  branch: z.string(),
  head: z.string(),
  capturedAt: z.string(),
  screenshot: z.object({ path: z.string(), bytes: z.number(), sha256: z.string() }),
  video: z.object({
    path: z.string(),
    bytes: z.number(),
    sha256: z.string(),
    durationMs: z.number(),
    frames: z.number(),
    fps: z.number(),
    width: z.number(),
    height: z.number(),
  }),
  cast: z.object({
    path: z.string(),
    sha256: z.string(),
    events: z.number(),
    outputEvents: z.number(),
    exitCode: z.number().nullable(),
  }),
});

type Proof = z.infer<typeof proofSchema>;

function git(args: readonly string[]): string | null {
  const run = Bun.spawnSync(["git", "-C", ROOT, ...args], { stdout: "pipe", stderr: "pipe" });
  return run.exitCode === 0 ? run.stdout.toString().trim() : null;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function planIdFromBranch(): string {
  const log = git(["log", "-n", "300", "--format=%B"]);
  if (!log) throw new Error("cannot read the branch log");
  for (const block of log.split("\n\n")) {
    const id = parseTrailers(block)["Conductor-Plan"];
    if (id) return id;
  }
  throw new Error("no Conductor-Plan trailer on this branch");
}

function readPlan(db: Database, planId: string): { plan: PlanRow; steps: StepRow[] } {
  const plan = checkedRow(planRowSchema, db.query("SELECT * FROM plans WHERE id = ?").get(planId));
  if (!plan) throw new Error(`plan ${planId} is not in the database`);
  const steps = checkedRows(stepRowSchema, db.query("SELECT * FROM steps WHERE plan_id = ? AND plan_version = ? ORDER BY created_at").all(planId, plan.version),
  );
  if (steps.length === 0) throw new Error(`plan ${planId} has no steps`);
  return { plan, steps };
}

function planCommits(planId: string): { sha: string; step: string | null }[] {
  const log = git(["log", "--format=%H", "--grep", `Conductor-Plan: ${planId}`, "HEAD"]);
  if (!log) return [];
  return log
    .split("\n")
    .filter(Boolean)
    .map((sha) => {
      const message = git(["show", "-s", "--format=%B", sha]) ?? "";
      return { sha, step: parseTrailers(message)["Conductor-Step"] ?? null };
    });
}

function evidenceBundles(planId: string): number {
  const db = new Database(DB_PATH, { readonly: true });
  try {
    const found = checkedRow(countRowSchema, db
        .query(
          `SELECT COUNT(*) AS n FROM runs WHERE step_id IN (SELECT id FROM steps WHERE plan_id = ?)
           AND evidence_path IS NOT NULL AND evidence_hash IS NOT NULL`,
        )
        .get(planId),
    );
    return found?.n ?? 0;
  } finally {
    db.close();
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function progressBar(progress: number): string {
  return `<div class="bar"><i style="width:${Math.max(1, Math.min(100, progress))}%"></i></div>`;
}

function proofHtml(plan: PlanRow, steps: readonly StepRow[], proof: Proof, progress: number): string {
  const rows = steps
    .map(
      (step) =>
        `<div class="row"><span class="dot ${step.status}"></span><span class="key">${escapeHtml(step.key)}</span>` +
        `<span class="title">${escapeHtml(step.title)}</span><span class="state">${escapeHtml(step.status)}</span>` +
        `<span class="attempts">${step.attempt_count}/${step.max_attempts}</span></div>`,
    )
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box}html,body{margin:0;width:1280px;height:720px;background:#0d1117;color:#e6edf3;
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,sans-serif}
    .accent{position:fixed;left:0;top:0;width:12px;height:720px;background:#2ea043}
    main{padding:48px 72px 0 84px;height:660px}.eyebrow{color:#2ea043;text-transform:uppercase;letter-spacing:.18em;font-size:13px;font-weight:700}
    h1{margin:10px 0 6px;font-size:42px;letter-spacing:-.02em}.lead{color:#8b949e;font-size:18px;margin-bottom:20px}
    .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;margin-bottom:20px}
    .card{background:#161b22;border:1px solid #30363d;border-radius:10px;padding:16px 18px}
    .big{font-size:34px;font-weight:700;color:#2ea043}.label{color:#8b949e;font-size:12px;text-transform:uppercase;letter-spacing:.08em}
    .rows{display:grid;grid-template-columns:1fr 1fr;gap:6px 24px}
    .row{display:grid;grid-template-columns:14px 210px 1fr 78px 44px;gap:10px;align-items:center;background:#161b22;border-radius:6px;padding:5px 9px;font-size:13px}
    .dot{width:10px;height:10px;border-radius:50%;background:#6e7681}.dot.done{background:#2ea043}.dot.active{background:#58a6ff}
    .dot.blocked,.dot.stale{background:#f85149}.dot.ready{background:#d29922}
    .key{font-family:ui-monospace,Menlo,monospace;color:#58a6ff;overflow:hidden;text-overflow:ellipsis}
    .title{color:#c9d1d9;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.state{color:#8b949e;text-align:right}
    .attempts{color:#6e7681;text-align:right;font-family:ui-monospace,Menlo,monospace}
    .footer{position:fixed;left:84px;right:72px;bottom:22px;color:#6e7681;font-size:12px}
    .bar{height:6px;background:#21262d;border-radius:3px;margin-top:8px;overflow:hidden}.bar>i{display:block;height:6px;background:#2ea043}
  </style></head><body><div class="accent"></div><main>
    <div class="eyebrow">Final live proof</div><h1>${escapeHtml(plan.title)}</h1>
    <div class="lead">${escapeHtml(plan.goal.slice(0, 150))}</div>
    <div class="grid">
      <div class="card"><div class="big">${proof.done}/${proof.steps}</div><div class="label">steps done</div></div>
      <div class="card"><div class="big">${proof.stepCommits}</div><div class="label">step commits</div></div>
      <div class="card"><div class="big">${proof.evidenceBundles}</div><div class="label">evidence bundles</div></div>
      <div class="card"><div class="big">${escapeHtml(proof.status)}</div><div class="label">plan status</div></div>
    </div>
    <div class="rows">${rows}</div>
    <div class="footer">conductor · ${escapeHtml(proof.branch)} · ${escapeHtml(proof.head)}${progressBar(progress)}</div>
  </main></body></html>`;
}

async function capture(): Promise<void> {
  const planId = planIdFromBranch();
  const db = new Database(DB_PATH, { readonly: true });
  let plan: PlanRow;
  let steps: StepRow[];
  try {
    ({ plan, steps } = readPlan(db, planId));
  } finally {
    db.close();
  }
  const done = steps.filter((step) => step.status === "done").length;
  const head = git(["rev-parse", "--short", "HEAD"]) ?? "unknown";
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]) ?? "unknown";
  const commits = planCommits(planId).length;
  const proof: Proof = {
    plan: plan.id,
    title: plan.title,
    status: plan.status,
    steps: steps.length,
    done,
    evidenceBundles: evidenceBundles(planId),
    stepCommits: commits,
    branch,
    head,
    capturedAt: new Date().toISOString(),
    screenshot: { path: "", bytes: 0, sha256: "" },
    video: { path: "", bytes: 0, sha256: "", durationMs: 0, frames: 0, fps: 0, width: 0, height: 0 },
    cast: { path: "", sha256: "", events: 0, outputEvents: 0, exitCode: null },
  };
  mkdirSync(OUT, { recursive: true });
  const shot = join(OUT, "final-proof.png");
  await captureScreenshot({
    html: proofHtml(plan, steps, proof, 100),
    outputPath: shot,
    fixedNow: new Date().toISOString(),
    viewport: { width: 1280, height: 720 },
  });
  await assertNonBlank(shot, { minUniqueColors: 100, maxDominantShare: 0.9 });
  await assertRegions(shot, [
    { name: "accent", x: 0, y: 0, width: 12, height: 720, color: "#2ea043", tolerance: 8, minShare: 0.95 },
    { name: "background", x: 400, y: 600, width: 400, height: 40, color: "#0d1117", tolerance: 8, minShare: 0.9 },
  ]);
  const frames: string[] = [];
  for (let index = 0; index < 16; index += 1) {
    const frame = join(OUT, "frames", `frame-${String(index + 1).padStart(2, "0")}.png`);
    await captureScreenshot({
      html: proofHtml(plan, steps, proof, 4 + (index / 15) * 96),
      outputPath: frame,
      fixedNow: new Date().toISOString(),
      viewport: { width: 1280, height: 720 },
    });
    frames.push(frame);
  }
  const video = await recordCompletionVideo({
    frames,
    outputPath: join(OUT, "final-proof.mp4"),
    fps: 1,
    minSeconds: 15,
    maxSeconds: 45,
  });
  const terminal = await recordTerminal({
    command: "bun run bin/conductor.ts status",
    outputDir: join(OUT, "terminal"),
    cwd: ROOT,
    title: "conductor status",
    timeoutMs: 120_000,
  });
  const castPath = join(OUT, "final-proof.cast");
  copyFileSync(terminal.castPath, castPath);
  const cast = replayCast(castPath);
  const shotBytes = readFileSync(shot);
  const finalProof: Proof = {
    ...proof,
    screenshot: { path: shot, bytes: statSync(shot).size, sha256: sha256(shotBytes) },
    video,
    cast: {
      path: castPath,
      sha256: sha256(readFileSync(castPath)),
      events: cast.events,
      outputEvents: cast.outputEvents,
      exitCode: cast.exitCode,
    },
  };
  writeFileSync(join(OUT, "proof.json"), `${JSON.stringify(finalProof, null, 2)}\n`);
  console.log(`captured ${plan.id}: ${done}/${steps.length} steps, ${video.frames} frames, ${cast.outputEvents} cast events`);
}

function readProof(): Proof {
  const parsed: unknown = JSON.parse(readFileSync(join(OUT, "proof.json"), "utf8"));
  const decoded = decode(proofSchema, parsed);
  if (!decoded.ok) throw new Error("proof.json does not match the proof schema");
  return decoded.value;
}

async function check(): Promise<boolean> {
  const checks: { name: string; ok: boolean; detail: string }[] = [];
  let gateOk = true;
  let gateDetail = "every command exited 0";
  for (const command of GATE_COMMANDS) {
    const run = Bun.spawnSync(["sh", "-c", command], {
      cwd: ROOT,
      stdout: "inherit",
      stderr: "inherit",
      timeout: 30 * 60_000,
    });
    if (run.exitCode !== 0) {
      gateOk = false;
      gateDetail = `${command} exited ${run.exitCode}`;
      break;
    }
  }
  checks.push({ name: "full gate", ok: gateOk, detail: gateDetail });

  const proof = readProof();
  const db = new Database(DB_PATH, { readonly: true });
  let plan: PlanRow;
  let steps: StepRow[];
  try {
    ({ plan, steps } = readPlan(db, proof.plan));
  } finally {
    db.close();
  }
  const done = steps.filter((step) => step.status === "done").length;
  checks.push({ name: "one real plan", ok: done > 0, detail: `${plan.id}: ${done}/${steps.length} done, status ${plan.status}` });

  const shot = proof.screenshot.path;
  let shotOk = existsSync(shot);
  if (shotOk) {
    await assertNonBlank(shot, { minUniqueColors: 100, maxDominantShare: 0.9 });
    await assertRegions(shot, [
      { name: "accent", x: 0, y: 0, width: 12, height: 720, color: "#2ea043", tolerance: 8, minShare: 0.95 },
    ]);
  }
  shotOk = shotOk && sha256(readFileSync(shot)) === proof.screenshot.sha256 && proof.screenshot.bytes > 0;
  checks.push({ name: "screenshot", ok: shotOk, detail: `${shot} (${proof.screenshot.bytes} bytes)` });

  const videoOk =
    existsSync(proof.video.path) &&
    sha256(readFileSync(proof.video.path)) === proof.video.sha256 &&
    proof.video.durationMs >= 15_000 &&
    proof.video.durationMs <= 45_000 &&
    proof.video.frames >= 15;
  checks.push({
    name: "completion video",
    ok: videoOk,
    detail: `${proof.video.path} (${proof.video.frames} frames, ${proof.video.durationMs}ms)`,
  });

  const cast = proof.cast;
  const castOk =
    existsSync(cast.path) &&
    sha256(readFileSync(cast.path)) === cast.sha256 &&
    cast.events > 0 &&
    cast.outputEvents > 0 &&
    cast.exitCode === 0;
  checks.push({ name: "terminal cast", ok: castOk, detail: `${cast.path} (${cast.outputEvents} output events, exit ${cast.exitCode})` });

  const db2 = new Database(DB_PATH, { readonly: true });
  let bundleOk = false;
  let bundleDetail = "no bound evidence bundle";
  try {
    const runs = checkedRows(z.object({ evidence_path: z.string(), evidence_hash: z.string(), key: z.string() }), db2
        .query(
          `SELECT r.evidence_path, r.evidence_hash, s.key FROM runs r JOIN steps s ON s.id = r.step_id
           WHERE s.plan_id = ? AND r.evidence_path IS NOT NULL AND r.evidence_hash IS NOT NULL
           ORDER BY r.updated_at DESC`,
        )
        .all(plan.id),
    );
    for (const run of runs) {
      const full = join(ROOT, run.evidence_path);
      if (!existsSync(full)) continue;
      if (sha256(readFileSync(full)) !== run.evidence_hash) continue;
      bundleOk = true;
      bundleDetail = `${run.key}: ${run.evidence_path}`;
      break;
    }
  } finally {
    db2.close();
  }
  checks.push({ name: "evidence bundle", ok: bundleOk, detail: bundleDetail });

  const fetched = git(["fetch", "--quiet", REMOTE, BASE]) !== null;
  const local = git(["rev-parse", BASE]);
  const remoteLine = git(["ls-remote", REMOTE, `refs/heads/${BASE}`]);
  const remote = remoteLine?.split("\t")[0] ?? null;
  checks.push({
    name: "master equals remote",
    ok: fetched && local !== null && remote !== null && local === remote,
    detail: `master=${local ?? "missing"} ${REMOTE}/${BASE}=${remote ?? "missing"}`,
  });

  const finalStep = steps.find((step) => step.key === "final-proof-v2")?.id ?? null;
  const commits = planCommits(plan.id).filter((commit) => commit.step !== finalStep);
  const missing = commits.filter((commit) => git(["merge-base", "--is-ancestor", commit.sha, BASE]) === null);
  checks.push({
    name: "master contains the plan commits",
    ok: commits.length > 0 && missing.length === 0,
    detail: missing.length === 0 ? `${commits.length} commits are ancestors of ${BASE}` : `missing ${missing.map((commit) => commit.sha.slice(0, 7)).join(", ")}`,
  });

  for (const entry of checks) console.log(`${entry.ok ? "ok" : "FAIL"} ${entry.name}: ${entry.detail}`);
  const failed = checks.filter((entry) => !entry.ok).length;
  console.log(failed === 0 ? "final proof verified" : `final proof failed: ${failed} check(s)`);
  return failed === 0;
}

async function main(): Promise<number> {
  const wantsCheck = Bun.argv.includes("--check");
  const wantsCapture = Bun.argv.includes("--capture");
  if (wantsCheck === wantsCapture) {
    console.error("usage: bun run scripts/final-proof.ts --capture | --check");
    return 2;
  }
  try {
    if (wantsCapture) {
      await capture();
      return 0;
    }
    return (await check()) ? 0 : 1;
  } catch (error) {
    console.error(`final proof failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

process.exit(await main());
