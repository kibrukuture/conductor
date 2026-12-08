import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ExplorationAdapter,
  type ExplorationRecord,
  judgeDogfoodOutcome,
  runDeterministicDogfood,
  runExplorationTask,
} from "#src/capabilities/browser/index.ts";
import { type ComputerSession, sandboxSkipReason, startComputerSession } from "#src/capabilities/computer/index.ts";
import { auditRecordingBundle } from "#src/capabilities/visual/index.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";
import { browserProofSkipReason } from "#test/browser-proof-gate.ts";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html, body { margin: 0; background: #ffffff; color: #111111; font: 16px sans-serif; }
  #banner { width: 240px; height: 120px; background: #1565c0; }
</style></head>
<body>
  <div id="banner"></div>
  <h1>Conductor dogfood</h1>
  <label for="name">Name</label><input id="name" value="">
  <button id="apply">Apply</button>
  <p id="status">idle</p>
  <script>
    document.getElementById("apply").addEventListener("click", () => {
      document.getElementById("status").textContent = "applied " + document.getElementById("name").value;
    });
  </script>
</body></html>`;

const skipReason = browserProofSkipReason() ?? sandboxSkipReason();
const explorationTest = skipReason ? test.skip : test;
const deterministicTest = skipReason ? test.skip : test;
const suffix = skipReason ? ` (skipped: ${skipReason})` : "";

let server: ReturnType<typeof Bun.serve>;
let session: ComputerSession | null = null;
let outputDir = "";

beforeAll(() => {
  if (skipReason) return;
  outputDir = mkdtempSync(join(tmpdir(), "browser-dogfood-"));
  server = Bun.serve({
    port: 0,
    fetch: () => new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }),
  });
}, 900_000);

afterAll(async () => {
  await server?.stop(true);
  await session?.stop();
});

function pageUrl(): string {
  return `http://127.0.0.1:${server.port}/`;
}

/** The VM is only needed by the exploration tests, and it competes with a browser launch. */
async function sandboxSession(): Promise<ComputerSession> {
  if (!session) session = await startComputerSession({ outputDir: join(outputDir, "sandbox"), timeoutMs: 600_000 });
  return session;
}

describe("deterministic dogfood", () => {
  deterministicTest(
    "fixed actions pass without a model and leave an action log",
    async () => {
      const run = await runDeterministicDogfood({
        url: pageUrl(),
        outputDir: join(outputDir, "deterministic-pass"),
        actions: [
          { kind: "expectVisible", target: "#banner" },
          { kind: "fill", target: "#name", text: "wedge" },
          { kind: "click", target: "#apply" },
          { kind: "expectText", text: "applied wedge" },
          { kind: "expectValue", target: "#name", text: "wedge" },
          { kind: "goto", url: pageUrl() },
          { kind: "expectText", text: "idle" },
        ],
      });

      expect(run.ok).toBe(true);
      expect(run.failure).toBeNull();
      expect(run.actions).toHaveLength(7);
      expect(run.actions.every((record) => record.ok)).toBe(true);
      expect(run.actions.map((record) => record.kind)).toEqual([
        "expectVisible",
        "fill",
        "click",
        "expectText",
        "expectValue",
        "goto",
        "expectText",
      ]);
      const capture = mustExist(run.captures[run.captures.length - 1], "deterministic capture");
      expect(capture).toContain("final.png");
      expect(existsSync(capture)).toBe(true);
      const recording = join(outputDir, "deterministic-pass", "recording.json");
      expect(existsSync(recording)).toBe(true);
      expect(auditRecordingBundle(recording)).toEqual([]);
      const log: unknown = JSON.parse(readFileSync(join(outputDir, "deterministic-pass", "actions.json"), "utf8"));
      expect(log).toMatchObject({ ok: true, failure: null });
    },
    120_000,
  );

  deterministicTest(
    "the first failed action names the failure and leaves a failure frame",
    async () => {
      const run = await runDeterministicDogfood({
        url: pageUrl(),
        outputDir: join(outputDir, "deterministic-failure"),
        actions: [
          { kind: "click", target: "#apply" },
          { kind: "expectText", text: "never rendered" },
        ],
      });

      expect(run.ok).toBe(false);
      expect(run.failure).toContain("never rendered");
      expect(run.actions).toHaveLength(2);
      expect(run.actions[1]?.ok).toBe(false);
      const capture = mustExist(run.captures[run.captures.length - 1], "failure capture");
      expect(capture).toContain("failure.png");
      expect(existsSync(capture)).toBe(true);
      const recording = join(outputDir, "deterministic-failure", "recording.json");
      expect(auditRecordingBundle(recording)).toContain("deterministic result did not pass");
    },
    120_000,
  );

  deterministicTest(
    "a deterministic pass is the only thing that can pass",
    async () => {
      const pass = await runDeterministicDogfood({
        url: pageUrl(),
        outputDir: join(outputDir, "deterministic-verdict"),
        actions: [{ kind: "expectText", text: "Conductor dogfood" }],
      });
      const outcome = judgeDogfoodOutcome({ deterministic: pass, exploration: null });
      expect(outcome.hasPassed).toBe(true);
      expect(outcome.reason).toBeNull();
      expect(auditRecordingBundle(join(outputDir, "deterministic-verdict", "recording.json"))).toEqual([]);
    },
    120_000,
  );
});

const RECORDED: ExplorationRecord = {
  prompt: "find the banner",
  steps: [{ action: "read banner", detail: "blue banner" }],
  truncated: false,
  session: "ghcr.io/trycua/linux:24.04",
  canSatisfyAcceptance: false,
  durationMs: 12,
};

describe("exploration is evidence, never a verdict", () => {
  test("an exploration alone cannot satisfy acceptance", () => {
    const outcome = judgeDogfoodOutcome({ deterministic: null, exploration: RECORDED });
    expect(outcome.hasPassed).toBe(false);
    expect(outcome.reason).toContain("cannot satisfy acceptance");
  });

  test("a failed deterministic run stays failed even with an exploration", () => {
    const outcome = judgeDogfoodOutcome({
      deterministic: {
        ok: false,
        actions: [],
        captures: [],
        failure: "expectText: missing",
        durationMs: 3,
      },
      exploration: RECORDED,
    });
    expect(outcome.hasPassed).toBe(false);
    expect(outcome.reason).toContain("expectText: missing");
  });

  explorationTest(
    `a bounded exploration runs inside the sandbox and is recorded${suffix}`,
    async () => {
      const active = await sandboxSession();
      const adapter: ExplorationAdapter = {
        name: "scripted-explorer",
        run: async (task, sandbox) => {
          const output = await sandbox.run(`printf '%s' 'probe:${task.prompt}'`);
          expect(output.exitCode).toBe(0);
          return [
            { action: "read banner", detail: output.stdout },
            { action: "read status", detail: "idle" },
          ];
        },
      };
      const record = await runExplorationTask({
        session: active,
        adapter,
        task: { prompt: "find the banner", maxSteps: 3 },
      });
      expect(record.steps).toHaveLength(2);
      expect(record.truncated).toBe(false);
      expect(record.session).toBe(active.image);
      expect(record.canSatisfyAcceptance).toBe(false);
      expect(record.steps[0]?.detail).toContain("probe:find the banner");

      const outcome = judgeDogfoodOutcome({ deterministic: null, exploration: record });
      expect(outcome.hasPassed).toBe(false);
      expect(outcome.reason).toContain("cannot satisfy acceptance");
    },
    900_000,
  );

  explorationTest(
    `an over-budget exploration is truncated and an invalid budget is refused${suffix}`,
    async () => {
      const active = await sandboxSession();
      const adapter: ExplorationAdapter = {
        name: "chatty-explorer",
        run: () => [
          { action: "one", detail: "1" },
          { action: "two", detail: "2" },
          { action: "three", detail: "3" },
          { action: "four", detail: "4" },
        ],
      };
      const record = await runExplorationTask({
        session: active,
        adapter,
        task: { prompt: "walk the page", maxSteps: 2 },
      });
      expect(record.steps).toHaveLength(2);
      expect(record.truncated).toBe(true);

      let refused: unknown = null;
      try {
        await runExplorationTask({ session: active, adapter, task: { prompt: "walk", maxSteps: 0 } });
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(ConductorError);
    },
    900_000,
  );
});
