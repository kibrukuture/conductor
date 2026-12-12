import { describe, expect, test } from "bun:test";
import {
  GitHubIntegration,
  HttpError,
  LinearIntegration,
  NotionIntegration,
  SentryIntegration,
  SlackIntegration,
  withRetry,
} from "#src/runtime/integrations.ts";
import { mustExist } from "#src/shared/core.ts";
import { fetchDouble } from "#test/checked-reads.ts";

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;

function mockFetch(route: Route): typeof fetch {
  return fetchDouble(async (input: string | URL | Request, init?: RequestInit) => {
    await Promise.resolve();
    return route(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url, init);
  });
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

describe("integrations", () => {
  test("linear normalizes issues with a stable dedupe key", async () => {
    const integration = new LinearIntegration({
      token: "lin",
      fetch: mockFetch(() =>
        json({
          data: {
            issues: {
              nodes: [
                {
                  id: "i1",
                  identifier: "ABC-1",
                  title: "Fix",
                  description: "body",
                  url: "https://l/1",
                  updatedAt: "2026-01-01T00:00:00Z",
                  priority: 2,
                },
              ],
            },
          },
        }),
      ),
      now: () => 1,
    });
    const events = await integration.fetchEvents(null);
    expect(events.length).toBe(1);
    expect(mustExist(events[0], "events[0]").payload.task.dedupeKey).toBe("linear:issue:i1:2026-01-01T00:00:00Z");
    expect(mustExist(events[0], "events[0]").payload.task.title).toContain("ABC-1");
    await integration.ack("2026-01-01T00:00:00Z");
    expect(await integration.healthCheck()).toEqual({ ok: true });
  });

  test("sentry includes the stack context", async () => {
    const integration = new SentryIntegration({
      token: "s",
      org: "o",
      project: "p",
      fetch: mockFetch(() =>
        json([
          {
            id: "s1",
            title: "TypeError",
            culprit: "src/a.ts",
            permalink: "https://s/1",
            firstSeen: "t1",
            lastSeen: "t2",
            count: 3,
            metadata: { value: "x is undefined", filename: "a.ts" },
          },
        ]),
      ),
      now: () => 2,
    });
    const events = await integration.fetchEvents(null);
    expect(mustExist(events[0], "events[0]").payload.task.dedupeKey).toBe("sentry:issue:s1:t1");
    expect(mustExist(events[0], "events[0]").payload.task.body).toContain("a.ts");
  });

  test("slack creates no tasks unless task creation is enabled", async () => {
    const disabled = new SlackIntegration({
      token: "x",
      channel: "C1",
      fetch: mockFetch(() => json({ ok: true, messages: [] })),
    });
    expect(await disabled.fetchEvents(null)).toEqual([]);

    const enabled = new SlackIntegration({
      token: "x",
      channel: "C1",
      taskCreation: true,
      fetch: mockFetch(() => json({ ok: true, messages: [{ ts: "123.4", text: "please fix the build" }] })),
      now: () => 3,
    });
    const events = await enabled.fetchEvents(null);
    expect(mustExist(events[0], "events[0]").payload.task.dedupeKey).toBe("slack:C1:123.4");
  });

  test("notion reads database rows", async () => {
    const integration = new NotionIntegration({
      token: "n",
      databaseId: "db",
      fetch: mockFetch(() =>
        json({
          results: [
            {
              id: "n1",
              last_edited_time: "t",
              url: "https://n/1",
              properties: { Name: { title: [{ plain_text: "Roadmap" }] } },
            },
          ],
        }),
      ),
      now: () => 4,
    });
    const events = await integration.fetchEvents(null);
    expect(mustExist(events[0], "events[0]").payload.task.title).toBe("Roadmap");
    expect(mustExist(events[0], "events[0]").payload.task.dedupeKey).toBe("notion:n1:t");
    expect(integration.canWrite).toBe(false);
  });

  test("github normalizes issues and pull requests", async () => {
    const integration = new GitHubIntegration({
      token: "g",
      owner: "o",
      repo: "r",
      fetch: mockFetch(() =>
        json([
          { number: 1, title: "bug", body: "b", html_url: "https://g/1", updated_at: "t1" },
          { number: 2, title: "pr", body: "b", html_url: "https://g/2", updated_at: "t2", pull_request: {} },
        ]),
      ),
      now: () => 5,
    });
    const events = await integration.fetchEvents(null);
    expect(mustExist(events[0], "events[0]").payload.task.dedupeKey).toContain("issue:1");
    expect(mustExist(events[1], "events[1]").payload.task.dedupeKey).toContain("pr:2");
  });

  test("withRetry backs off on 429 and then succeeds", async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        await Promise.resolve();
        calls++;
        if (calls === 1) throw new HttpError(429, "rate limited", 1);
        return "ok";
      },
      { sleep: async () => {} },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(2);
  });

  test("healthCheck reports a failure without throwing", async () => {
    const integration = new SentryIntegration({
      token: "s",
      org: "o",
      project: "p",
      fetch: mockFetch(() => json({ detail: "nope" }, 500)),
    });
    const health = await integration.healthCheck();
    expect(health.ok).toBe(false);
  });
});
