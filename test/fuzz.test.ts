import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { parsePlanProposal } from "#src/agent/planner.ts";
import { handleMcpMessage, type JsonRpcResponse } from "#src/app/mcp.ts";
import { normalizeWebhook } from "#src/runtime/webhooks.ts";
import { ConductorError } from "#src/shared/core.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const INTEGRATIONS = ["linear", "sentry", "slack", "github", "notion", "unknown"];

const header = fc.oneof(
  fc.constant(new Headers()),
  fc.dictionary(fc.constantFrom("x-github-event", "content-type"), fc.string()).map((entries) => new Headers(entries)),
);

// Any JSON value, so the fuzzer reaches nested fields and not only the top level.
const body = fc.oneof(
  fc.jsonValue().map((value) => JSON.stringify(value)),
  fc.string(),
);

describe("fuzz: webhooks", () => {
  test("normalizeWebhook never crashes and only emits well-formed tasks", () => {
    fc.assert(
      fc.property(fc.constantFrom(...INTEGRATIONS), header, body, (integration, headers, raw) => {
        const events = normalizeWebhook(integration, headers, raw, 1);
        expect(Array.isArray(events)).toBe(true);
        for (const event of events) {
          expect(event.type).toBe("integration_task_created");
          expect(typeof event.payload.task.sourceId).toBe("string");
          expect(typeof event.payload.task.dedupeKey).toBe("string");
          expect(event.payload.task.dedupeKey.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe("fuzz: planner", () => {
  test("parsePlanProposal returns a proposal or a ConductorError", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        try {
          const proposal = parsePlanProposal(text);
          expect(typeof proposal.title).toBe("string");
          expect(Array.isArray(proposal.steps)).toBe(true);
        } catch (error) {
          expect(error).toBeInstanceOf(ConductorError);
        }
      }),
      { numRuns: 500 },
    );
  });

  test("a fenced but hostile JSON body still yields a typed outcome", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const text = `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
        try {
          const proposal = parsePlanProposal(text);
          expect(Array.isArray(proposal.steps)).toBe(true);
        } catch (error) {
          expect(error).toBeInstanceOf(ConductorError);
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe("fuzz: MCP", () => {
  const message = fc.record({
    jsonrpc: fc.constant("2.0"),
    id: fc.oneof(fc.integer(), fc.string(), fc.constant(null)),
    method: fc.oneof(
      fc.constantFrom("initialize", "ping", "tools/list", "tools/call", "bogus/method", "notifications/initialized"),
      fc.string(),
    ),
    params: fc.option(
      fc.oneof(
        fc.dictionary(fc.string(), fc.jsonValue()),
        fc.record({ name: fc.string(), arguments: fc.dictionary(fc.string(), fc.jsonValue()) }),
      ),
      { nil: undefined },
    ),
  });

  test("handleMcpMessage always answers with a JSON-RPC response or nothing", async () => {
    const ctx = makeCtx({ attach: true });
    await fc.assert(
      fc.asyncProperty(message, async (raw) => {
        const response: JsonRpcResponse | null = await handleMcpMessage(ctx.conductor, raw);
        if (response !== null) {
          expect(response.jsonrpc).toBe("2.0");
          const hasResult = response.result !== undefined;
          const hasError = response.error !== undefined;
          expect(hasResult || hasError).toBe(true);
        }
      }),
      { numRuns: 500 },
    );
  });

  test("an unknown tool is a protocol error, not a crash", async () => {
    const ctx = makeCtx();
    const response = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "conductor_does_not_exist", arguments: {} },
    });
    expect(response?.error?.code).toBe(-32602);
  });
});
