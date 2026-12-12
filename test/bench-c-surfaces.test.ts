import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { lintAcceptance } from "#src/agent/acceptance.ts";
import { parsePlanProposal, validateProposal } from "#src/agent/planner.ts";
import { composePrompt } from "#src/agent/prompt.ts";
import { attributeFailure } from "#src/agent/verify.ts";
import { estimatedCost, modelCost, parseModelSpec, readUsage, resolveModel } from "#src/capabilities/models/index.ts";
import { indexFor, recall, remember, sanitizeFtsQuery, searchIndex } from "#src/engine/domain.ts";
import { constantTimeEquals, extractChallenge, normalizeWebhook, verifySignature } from "#src/runtime/webhooks.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { InMemoryMetrics, metricKey } from "#src/telemetry/metrics.ts";
import { HttpSpanExporter, RecordingTracer } from "#src/telemetry/tracing.ts";
import { decoded, fetchDouble } from "#test/checked-reads.ts";

const now = 1_700_000_000_000;

describe("bench: search and memory", () => {
  test("31 sanitizer strips FTS operators", () => {
    expect(sanitizeFtsQuery("a OR b*")).toBe('"a" AND "OR" AND "b"');
  });
  test("32 OR mode joins terms", () => {
    expect(sanitizeFtsQuery("a b", "OR")).toBe('"a" OR "b"');
  });
  test("33 attribution: foreign files are not ours", () => {
    expect(attributeFailure("src/other.ts:1: err", ["src/mine.ts"]).related).toBe(false);
  });
  test("34 attribution: a changed file is ours", () => {
    expect(attributeFailure("src/mine.ts:1: err", ["src/mine.ts"]).related).toBe(true);
  });
  test("35 attribution: no paths means unknown, so related", () => {
    expect(attributeFailure("exit 2", ["src/mine.ts"]).related).toBe(true);
  });
  test("36 recall is workspace scoped", () => {
    const db = openDatabase(":memory:");
    db.query(
      "INSERT INTO workspaces (id,name,root_path,policy_json,created_at,updated_at) VALUES ('w1','w','/tmp','{}',0,0)",
    ).run();
    remember(db, { workspaceId: "w1", kind: "note", text: "the parser rejects trailing commas", now });
    expect(recall(db, "parser commas", { workspaceId: "w1" }).length).toBe(1);
    expect(recall(db, "parser commas", { workspaceId: "w2" }).length).toBe(0);
  });
  test("37 recall ignores stopwords", () => {
    const db = openDatabase(":memory:");
    db.query(
      "INSERT INTO workspaces (id,name,root_path,policy_json,created_at,updated_at) VALUES ('w1','w','/tmp','{}',0,0)",
    ).run();
    remember(db, { workspaceId: "w1", kind: "note", text: "parser detail", now });
    expect(recall(db, "the a of parser", { workspaceId: "w1" }).length).toBe(1);
  });
  test("38 a memory query with no content returns nothing", () => {
    const db = openDatabase(":memory:");
    expect(recall(db, "the a of", { workspaceId: "w1" })).toEqual([]);
  });
  test("39 searching the same entity twice replaces its text", () => {
    const db = openDatabase(":memory:");

    indexFor(db, "step", "s1", "alpha beta", now);
    indexFor(db, "step", "s1", "gamma delta", now);
    expect(searchIndex(db, "alpha")).toEqual([]);
    expect(searchIndex(db, "gamma").length).toBe(1);
  });
});

describe("bench: prompt", () => {
  const input = {
    goal: "ship it",
    step: { key: "s1", title: "one", description: "d" },
    acceptance: [{ kind: "command" as const, command: "bun test" }],
    constraints: ["no force push"],
    context: { taskBody: "task" },
    notDo: ["do not touch x"],
    verification: { command: "bun test", expected: "exit 0" },
  };
  test("40 full prompt has every section in order", () => {
    const text = composePrompt(input, { tokenBudget: 12_000 }).text;
    const order = [
      "## Goal",
      "## Current step",
      "## Acceptance criteria",
      "## Constraints",
      "## Relevant context",
      "## Previous attempt",
      "## What not to do",
      "## Verification",
    ];
    const positions = order.map((s) => text.indexOf(s));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });
  test("41 delta omits goal and constraints", () => {
    const text = composePrompt(input, { tokenBudget: 12_000, delta: true }).text;
    expect(text).not.toContain("## Goal");
    expect(text).not.toContain("## Constraints");
  });
  test("42 secrets are redacted", () => {
    const result = composePrompt(
      { ...input, context: { taskBody: "token sk-abcdefghijklmnop" } },
      { tokenBudget: 12_000, secrets: ["sk-abcdefghijklmnop"] },
    );
    expect(result.text).not.toContain("sk-abcdefghijklmnop");
    expect(result.isRedacted).toBe(true);
  });
  test("43 a long context is truncated to the budget", () => {
    const result = composePrompt({ ...input, context: { taskBody: "x".repeat(100_000) } }, { tokenBudget: 2_000 });
    expect(result.tokens).toBeLessThan(4_000);
    expect(result.text).toContain("[...truncated]");
  });
  test("44 deliberate adds the discipline lines", () => {
    const text = composePrompt(input, { tokenBudget: 12_000, deliberate: true }).text;
    expect(text).toContain("write a 2-3 line approach before editing");
    expect(text).toContain("test edge cases");
  });
  test("45 the verification command is always present", () => {
    for (const delta of [false, true]) {
      const text = composePrompt(input, { tokenBudget: 12_000, delta }).text;
      expect(text).toContain("bun test");
      expect(text).toContain("Expected: exit 0");
    }
  });
});

describe("bench: planner and acceptance lint", () => {
  const proposal = {
    title: "t",
    goal: "g",
    steps: [{ key: "a", title: "a", description: "d", acceptance: [{ kind: "command", command: "true" }] }],
  };
  test("46 parses a json fence", () => {
    expect(parsePlanProposal(`\`\`\`json\n${JSON.stringify(proposal)}\n\`\`\``).title).toBe("t");
  });
  test("47 parses a bare fence", () => {
    expect(parsePlanProposal(`\`\`\`\n${JSON.stringify(proposal)}\n\`\`\``).goal).toBe("g");
  });
  test("48 normalizes id to key", () => {
    const parsed = parsePlanProposal(
      `\`\`\`json\n${JSON.stringify({ ...proposal, steps: [{ id: "x", title: "x", description: "d", acceptance: [1] }] })}\n\`\`\``,
    );
    expect(mustExist(parsed.steps[0], "parsed.steps[0]").key).toBe("x");
  });
  test("49 a missing title defaults instead of throwing", () => {
    const parsed = parsePlanProposal(`\`\`\`json\n${JSON.stringify({ goal: "g", steps: proposal.steps })}\n\`\`\``);
    expect(parsed.title.length).toBeGreaterThan(0);
  });
  test("50 a cycle is rejected", () => {
    expect(() =>
      validateProposal({
        ...proposal,
        steps: [{ ...mustExist(proposal.steps[0], "proposal.steps[0]"), dependsOn: ["a"] }],
      }),
    ).toThrow(/cycle/);
  });
  test("51 a step without acceptance is rejected", () => {
    expect(() =>
      validateProposal({
        ...proposal,
        steps: [{ ...mustExist(proposal.steps[0], "proposal.steps[0]"), acceptance: [] }],
      }),
    ).toThrow(/no acceptance/);
  });
  test("52 the linter flags a grep-only check", () => {
    expect(
      mustExist(
        lintAcceptance([{ kind: "command", command: "grep -q x y" }]).findings[0],
        "lintAcceptance([{ kind:  command , command:  grep",
      ).code,
    ).toBe("weak_command");
  });
  test("53 the linter accepts a real runner", () => {
    expect(lintAcceptance([{ kind: "command", command: "bun test" }]).level).toBe("ok");
  });
});

describe("bench: webhooks", () => {
  const secret = "s3cret";
  const body = '{"a":1}';
  const digest = createHmac("sha256", secret).update(body).digest("hex");
  test("54 a valid signature passes", () => {
    expect(verifySignature(secret, body, `sha256=${digest}`)).toBe(true);
  });
  test("55 a tampered body fails", () => {
    expect(verifySignature(secret, `${body} `, `sha256=${digest}`)).toBe(false);
  });
  test("56 constant time equality", () => {
    expect(constantTimeEquals("abc", "abc")).toBe(true);
    expect(constantTimeEquals("abc", "abd")).toBe(false);
  });
  test("57 the slack challenge is extracted", () => {
    expect(extractChallenge('{"type":"url_verification","challenge":"xyz"}')).toBe("xyz");
  });
  test("58 linear normalization", () => {
    const events = normalizeWebhook(
      "linear",
      new Headers(),
      JSON.stringify({ data: { id: "i1", identifier: "A-1", title: "t", updatedAt: "u" } }),
      now,
    );
    expect(mustExist(events[0], "events[0]").payload.task.dedupeKey).toBe("linear:issue:i1:u");
  });
  test("59 malformed bodies yield no events", () => {
    expect(normalizeWebhook("linear", new Headers(), "{nope", now)).toEqual([]);
    expect(normalizeWebhook("unknown", new Headers(), "{}", now)).toEqual([]);
  });
});

describe("bench: routing and cost", () => {
  test("60 a variant is parsed", () => {
    expect(parseModelSpec("m#high")).toEqual({ model: "m", variant: "high" });
  });
  test("61 a requested healthy model wins", () => {
    const catalog = { roles: { plan: [], execute: ["a", "b"], review: [] } };
    expect(resolveModel(catalog, "execute", { isDown: () => false }, 0, "b").model).toBe("b");
  });
  test("62 a down model is skipped", () => {
    const catalog = { roles: { plan: [], execute: ["a", "b"], review: [] } };
    const result = resolveModel(catalog, "execute", { isDown: (m: string) => m === "a" }, 0);
    expect(result.model).toBe("b");
    expect(result.skippedModels).toEqual(["a"]);
  });
  test("63 cost math", () => {
    expect(modelCost("m", { input: 1_000_000, output: 0 }, { m: { inputPerMTok: 3, outputPerMTok: 15 } })).toBe(3);
  });
  test("64 usage shape fallback", () => {
    expect(readUsage({ inputTokens: 5, outputTokens: 2 })).toEqual({ input: 5, output: 2 });
  });
  test("65 an unpriced model is infinitely expensive to rank", () => {
    expect(estimatedCost("unknown", {})).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("bench: tracing and metrics", () => {
  test("66 spans get hex ids", () => {
    const tracer = new RecordingTracer();
    tracer.startSpan("x").end();
    expect(mustExist(tracer.spans[0], "tracer.spans[0]").traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(mustExist(tracer.spans[0], "tracer.spans[0]").spanId).toMatch(/^[0-9a-f]{16}$/);
  });
  test("67 the OTLP payload is valid json with a service name", () => {
    const tracer = new RecordingTracer();
    tracer.startSpan("x", { a: 1 }).end();
    const payload = new HttpSpanExporter(tracer, { endpoint: "http://x", serviceName: "svc" }).buildPayload();
    const spans = decoded(
      payload["resourceSpans"],
      z.array(
        z.object({
          resource: z.object({
            attributes: z.array(z.object({ value: z.object({ stringValue: z.string().optional() }) })),
          }),
        }),
      ),
    );
    const resource = mustExist(spans[0], "spans[0]").resource.attributes[0];
    expect(mustExist(resource, "resource").value.stringValue).toBe("svc");
    expect(JSON.parse(JSON.stringify(payload))).toBeTruthy();
  });
  test("68 a successful export drains the buffer", async () => {
    const tracer = new RecordingTracer();
    tracer.startSpan("x").end();
    const ok = new HttpSpanExporter(tracer, {
      endpoint: "http://x",
      fetch: fetchDouble(async () => {
        await Promise.resolve();
        return new Response("{}", { status: 200 });
      }),
    });
    expect(await ok.flush()).toBe(true);
    expect(tracer.spans.length).toBe(0);
  });
  test("69 a failed export keeps the spans and does not throw", async () => {
    const tracer = new RecordingTracer();
    tracer.startSpan("x").end();
    const bad = new HttpSpanExporter(tracer, {
      endpoint: "http://x",
      fetch: fetchDouble(async () => {
        await Promise.resolve();
        return new Response("no", { status: 500 });
      }),
    });
    expect(await bad.flush()).toBe(false);
    expect(tracer.spans.length).toBe(1);
  });
  test("70 counters and gauges are recorded", () => {
    const metrics = new InMemoryMetrics();
    metrics.increment("runs");
    metrics.increment("runs");
    metrics.gauge("queue", 3);
    expect(metrics.snapshot()).toEqual({ counters: { runs: 2 }, gauges: { queue: 3 } });
  });
  test("71 tag keys are sorted", () => {
    expect(metricKey("x", { b: "2", a: "1" })).toBe("x{a=1,b=2}");
  });
});
