import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  autoMerge,
  type CalibrationCase,
  type CheckFacts,
  calibrateReferee,
  type MergeModel,
  type MergePort,
  type MergeProtection,
  type PullRequestFacts,
  seededCases,
  writeCalibration,
} from "#src/capabilities/truth/index.ts";
import { parseJson, rows } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;
const CALIBRATION_NOW = NOW - 60_000;

function cleanCase(): CalibrationCase {
  return {
    id: "clean-1",
    kind: "clean",
    label: "clean",
    facts: {
      planId: "clean-1",
      branch: "calibration",
      base: "base",
      commit: "commit",
      diff: "diff --git a/src/a.ts b/src/a.ts\n+export const a = 1;\n",
      changedPaths: ["src/a.ts"],
      checks: [{ name: "gate", hasPassed: true }],
      evidenceHash: "a".repeat(64),
    },
  };
}

const calibrationModel: MergeModel = {
  review(prompt) {
    const seeded =
      prompt.includes("Plan: deleted-test") ||
      prompt.includes("Plan: weakened-assertion") ||
      prompt.includes("Plan: broken-route");
    const path = prompt.includes("Plan: broken-route") ? "src/app/http.ts" : "test/example.test.ts";
    return Promise.resolve(
      seeded
        ? {
            verdict: "block",
            findings: [
              {
                path,
                line: 1,
                detail: "seeded regression",
                evidence: "the diff removes covered behaviour",
              },
            ],
          }
        : { verdict: "clean", findings: [] },
    );
  },
  critique() {
    return Promise.resolve({ agrees: true, evidence: "the gate passed and the review is grounded" });
  },
};

async function calibrationFile(): Promise<string> {
  const report = await calibrateReferee([...seededCases(), cleanCase()], {
    now: CALIBRATION_NOW,
    model: calibrationModel,
    head: "head-sha",
    modelName: "fake",
  });
  const path = join(mkdtempSync(join(tmpdir(), "conductor-auto-merge-")), "merge-calibration.json");
  writeCalibration(path, report);
  return path;
}

interface PortOptions {
  readonly protection?: Partial<MergeProtection>;
  readonly pull?: PullRequestFacts;
  readonly checks?: readonly CheckFacts[];
  readonly review?: unknown;
}

class FakePort implements MergePort {
  readonly protectionFacts: MergeProtection;
  readonly pull: PullRequestFacts;
  readonly checkFacts: readonly CheckFacts[];
  readonly reviewFacts: unknown;
  enqueued = false;
  closed = false;
  called = 0;

  constructor(options: PortOptions = {}) {
    this.protectionFacts = {
      mergeQueue: "github",
      hasAdminBypass: false,
      squash: false,
      force: false,
      delete: false,
      ...options.protection,
    };
    this.pull = options.pull ?? { number: 7, url: "https://example.test/pr/7", headSha: "head-sha", state: "open" };
    this.checkFacts = options.checks ?? [
      { name: "gate", conclusion: "success" },
      { name: "ai-merge-review", conclusion: "success" },
    ];
    this.reviewFacts =
      options.review === undefined
        ? { decision: "pass", model: "fake", promptHash: "prompt-hash", diffHash: "diff-hash" }
        : options.review;
  }

  protection(): Promise<MergeProtection> {
    this.called += 1;
    return Promise.resolve(this.protectionFacts);
  }

  ensurePullRequest(): Promise<PullRequestFacts> {
    this.called += 1;
    return Promise.resolve(this.pull);
  }

  checks(): Promise<readonly CheckFacts[]> {
    this.called += 1;
    return Promise.resolve(this.checkFacts);
  }

  reviewVerdict(): Promise<unknown> {
    this.called += 1;
    return Promise.resolve(this.reviewFacts);
  }

  enqueue(): Promise<{ queueId: string }> {
    this.enqueued = true;
    return Promise.resolve({ queueId: "queue-1" });
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

function request(port: FakePort, calibrationPath: string, overrides: Record<string, unknown> = {}) {
  return {
    port,
    planId: "plan-1",
    branch: "conductor/plan",
    base: "master",
    title: "Land plan",
    body: "AI landing",
    calibrationPath,
    now: NOW,
    maxCalibrationAgeMs: 3_600_000,
    ...overrides,
  };
}

describe("auto merge", () => {
  test("queues when calibration, protection, checks and review are green", async () => {
    const db = openDatabase(":memory:");
    const port = new FakePort();
    const outcome = await autoMerge(request(port, await calibrationFile(), { db }));
    expect(outcome.status).toBe("queued");
    if (outcome.status !== "queued") return;
    expect(outcome.queueId).toBe("queue-1");
    expect(port.enqueued).toBe(true);
    expect(outcome.checksHash).toHaveLength(64);
    expect(outcome.reviewHash).toHaveLength(64);

    const events = rows<{ event: string; payload_json: string }>(
      db.query("SELECT event, payload_json FROM truth_events WHERE event = 'plan.merge_queued'").all(),
    );
    expect(events).toHaveLength(1);
    const payload = parseJson<{ queueId?: string; review?: { decision?: string }; checksHash?: string }>(
      events[0]?.payload_json ?? "{}",
      {},
    );
    expect(payload.queueId).toBe("queue-1");
    expect(payload.review?.decision).toBe("pass");
    expect(payload.checksHash).toHaveLength(64);
  });

  test("serialized landing merges by compare-and-swap and closes the PR", async () => {
    const db = openDatabase(":memory:");
    const port = new FakePort({ protection: { mergeQueue: "serialized-cas" } });
    let landedBranch = "";
    const outcome = await autoMerge(
      request(port, await calibrationFile(), {
        db,
        land: (input: { branch: string; commit: string }) => {
          landedBranch = input.branch;
          return Promise.resolve({ landed: true, commit: "merge-sha" });
        },
      }),
    );
    expect(outcome.status).toBe("merged");
    if (outcome.status !== "merged") return;
    expect(outcome.mergeCommit).toBe("merge-sha");
    expect(landedBranch).toBe("conductor/plan");
    expect(port.closed).toBe(true);
    const events = rows<{ event: string }>(
      db.query("SELECT event FROM truth_events WHERE event = 'plan.auto_merged'").all(),
    );
    expect(events).toHaveLength(1);
  });

  test("missing or stale calibration blocks before any check work", async () => {
    const isMissing = new FakePort();
    const missingOutcome = await autoMerge(
      request(isMissing, join(mkdtempSync(join(tmpdir(), "conductor-auto-missing-")), "absent.json")),
    );
    expect(missingOutcome.status).toBe("blocked");
    if (missingOutcome.status === "blocked") expect(missingOutcome.kind).toBe("calibration");
    expect(isMissing.enqueued).toBe(false);

    const stale = new FakePort();
    const staleOutcome = await autoMerge(request(stale, await calibrationFile(), { now: NOW + 7_200_000 }));
    expect(staleOutcome.status).toBe("blocked");
    if (staleOutcome.status === "blocked") expect(staleOutcome.kind).toBe("calibration");
  });

  test("protection with bypass, squash, force or delete blocks", async () => {
    for (const protection of [{ hasAdminBypass: true }, { squash: true }, { force: true }, { delete: true }]) {
      const port = new FakePort({ protection });
      const outcome = await autoMerge(request(port, await calibrationFile()));
      expect(outcome.status).toBe("blocked");
      if (outcome.status === "blocked") expect(outcome.kind).toBe("protection");
      expect(port.called).toBe(1);
    }
  });

  test("red checks or a bad review leave the PR open", async () => {
    const red = new FakePort({
      checks: [
        { name: "gate", conclusion: "failure" },
        { name: "ai-merge-review", conclusion: "success" },
      ],
    });
    const redOutcome = await autoMerge(request(red, await calibrationFile()));
    expect(redOutcome.status).toBe("blocked");
    if (redOutcome.status === "blocked") expect(redOutcome.kind).toBe("checks");
    expect(red.enqueued).toBe(false);
    expect(red.closed).toBe(false);

    const noReview = new FakePort({ review: null });
    const noReviewOutcome = await autoMerge(request(noReview, await calibrationFile()));
    expect(noReviewOutcome.status).toBe("blocked");
    if (noReviewOutcome.status === "blocked") expect(noReviewOutcome.kind).toBe("review");

    const blockReview = new FakePort({
      review: { decision: "block", model: "fake", promptHash: "p", diffHash: "d" },
    });
    const blockOutcome = await autoMerge(request(blockReview, await calibrationFile()));
    expect(blockOutcome.status).toBe("blocked");
    if (blockOutcome.status === "blocked") expect(blockOutcome.kind).toBe("review");
  });

  test("a failed serialized landing blocks and does not close the PR", async () => {
    const port = new FakePort({ protection: { mergeQueue: "serialized-cas" } });
    const outcome = await autoMerge(
      request(port, await calibrationFile(), {
        land: () => Promise.resolve({ landed: false, reason: "conflict" }),
      }),
    );
    expect(outcome.status).toBe("blocked");
    if (outcome.status === "blocked") expect(outcome.kind).toBe("land");
    expect(port.closed).toBe(false);
  });

  test("a closed PR and a missing land function are named failures", async () => {
    const closed = new FakePort({ pull: { number: 7, url: "u", headSha: "head-sha", state: "closed" } });
    const closedOutcome = await autoMerge(request(closed, await calibrationFile()));
    expect(closedOutcome.status).toBe("blocked");
    if (closedOutcome.status === "blocked") expect(closedOutcome.kind).toBe("pull_request");

    const serialized = new FakePort({ protection: { mergeQueue: "serialized-cas" } });
    const noLand = await autoMerge(request(serialized, await calibrationFile()));
    expect(noLand.status).toBe("blocked");
    if (noLand.status === "blocked") expect(noLand.kind).toBe("land");
  });
});
