import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  blockOnExhaustion,
  type ComputerSession,
  runFeedbackLoop,
  sandboxSkipReason,
  startComputerSession,
} from "#src/capabilities/computer/index.ts";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { assertRegions, auditRecordingBundle } from "#src/capabilities/visual/index.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { browserProofSkipReason } from "#test/browser-proof-gate.ts";
import { makeCtx } from "#test/helpers.ts";

const skipReason = browserProofSkipReason() ?? sandboxSkipReason();
const loopTest = skipReason ? test.skip : test;
const suffix = skipReason ? ` (skipped: ${skipReason})` : "";

let session: ComputerSession | null = null;
let outputDir = "";

beforeAll(async () => {
  if (skipReason) return;
  outputDir = mkdtempSync(join(tmpdir(), "computer-feedback-"));
  session = await startComputerSession({ outputDir, timeoutMs: 600_000 });
}, 900_000);

afterAll(async () => {
  await session?.stop();
});

const WINDOW =
  "export DISPLAY=:1; setsid -f xfce4-terminal --title=conductor-feedback --geometry=60x20+100+100 " +
  "--color-bg=#d32f2f --color-text=#ffffff -x sh -c 'sleep 300'; " +
  "for i in $(seq 1 100); do xdotool search --onlyvisible --name conductor-feedback >/dev/null 2>&1 && exit 0; sleep 0.2; done; exit 1";

describe("computer feedback loop", () => {
  loopTest(
    `a broken surface is detected, repaired once and passes${suffix}`,
    async () => {
      const active = session;
      if (!active) throw new Error("no sandbox");
      const opened = await active.run(WINDOW, 120_000);
      expect(opened.exitCode).toBe(0);

      let repairs = 0;
      let observation = 0;
      const outcome = await runFeedbackLoop({
        session: active,
        outputDir,
        maxAttempts: 3,
        launch: async () => {
          await active.run("rm -f /tmp/feedback-ready");
        },
        observe: async () => {
          observation += 1;
          const state = await active.run("test -f /tmp/feedback-ready && echo ready || echo broken");
          const capture = await active.screenshot(`observe-${observation}`);
          return `${state.stdout.trim()}|${capture.path}`;
        },
        assert: async (seen) => {
          const [state, path] = seen.split("|");
          if (state !== "ready") throw new Error(`surface is ${state}`);
          if (!path) throw new Error("no screenshot");
          await assertRegions(path, [
            { name: "window", x: 250, y: 190, width: 100, height: 30, color: "#d32f2f", tolerance: 20, minShare: 0.9 },
          ]);
        },
        repair: async (failure) => {
          repairs += 1;
          expect(failure).toContain("broken");
          await active.run("touch /tmp/feedback-ready");
        },
      });

      expect(outcome.hasPassed).toBe(true);
      expect(outcome.exhausted).toBe(false);
      expect(outcome.iterations).toBe(2);
      expect(repairs).toBe(1);
      expect(outcome.attempts[0]?.hasPassed).toBe(false);
      expect(outcome.attempts[0]?.evidence?.before).toContain("feedback-1-before");
      expect(outcome.attempts[0]?.evidence?.after).toContain("feedback-1-after");
      expect(existsSync(outcome.attempts[0]?.evidence?.before ?? "")).toBe(true);
      expect(outcome.attempts[1]?.hasPassed).toBe(true);
      expect(outcome.actions.join("\n")).toContain("repair");
      expect(existsSync(outcome.recordingPath)).toBe(true);
      expect(auditRecordingBundle(outcome.recordingPath)).toEqual([]);
    },
    900_000,
  );

  loopTest(
    `an unfixable surface blocks with evidence${suffix}`,
    async () => {
      const active = session;
      if (!active) throw new Error("no sandbox");
      const ctx = makeCtx({ attach: true });
      const plan = ctx.conductor.createPlan({
        sessionId: ctx.sessionId,
        title: "feedback",
        goal: "prove the loop",
        steps: [
          {
            key: "ui",
            title: "UI",
            description: "desktop surface",
            acceptance: [{ kind: "command", command: "true" }],
          },
        ],
      });
      const step = getPlanSteps(ctx.db, plan.id)[0];
      if (!step) throw new Error("missing step");
      ctx.db.query("UPDATE steps SET status = 'ready' WHERE id = ?").run(step.id);

      const outcome = await runFeedbackLoop({
        session: active,
        outputDir,
        maxAttempts: 2,
        launch: () => {},
        observe: () => "still broken",
        assert: () => {
          throw new Error("the surface never became ready");
        },
        repair: () => {},
      });

      expect(outcome.hasPassed).toBe(false);
      expect(outcome.exhausted).toBe(true);
      expect(outcome.iterations).toBe(2);
      expect(outcome.bundlePath).not.toBeNull();
      expect(existsSync(outcome.bundlePath ?? "")).toBe(true);
      expect(outcome.repairPrompt).toContain("the surface never became ready");
      expect(outcome.evidence).not.toBeNull();
      expect(auditRecordingBundle(outcome.recordingPath)).toContain("deterministic result did not pass");

      const blocked = blockOnExhaustion({ db: ctx.db, now: ctx.clock.now() }, step.id, outcome);
      expect(blocked.status).toBe("blocked");
      const audits = checkedRows(
        z.object({ after_json: z.string() }),
        ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'step.feedback_exhausted'").all(),
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]?.after_json).toContain("feedback.json");
    },
    900_000,
  );
});
