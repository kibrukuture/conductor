import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { runCli } from "#src/app/cli.ts";
import { callTool } from "#src/app/mcp/call-tool.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const TRANSPORTS = ["cli", "mcp"] as const;
const PRIORITIES = [-1000, -1, 0, 1, 10, 999, 1000, 1.5, "12", "abc"] as const;
const STATUSES = ["draft", "active", "paused", "blocked", "done"] as const;
const REASONS = [null, "", "why", "  spaced  ", "причина-日本語"] as const;

function clamp(priority: number): number {
  return Math.max(1, Math.min(999, Math.trunc(priority)));
}

describe("priority CLI and MCP matrix", () => {
  test("500 distinct cases behave the same through CLI and MCP", async () => {
    const ctx = makeCtx({ attach: true });
    const seen = new Set<string>();
    let executed = 0;

    for (const transport of TRANSPORTS) {
      for (const priority of PRIORITIES) {
        for (const status of STATUSES) {
          for (const reason of REASONS) {
            const key = `${transport}|${String(priority)}|${status}|${String(reason)}`;
            expect(seen.has(key)).toBe(false);
            seen.add(key);

            const plan = ctx.conductor.createPlan({
              sessionId: ctx.sessionId,
              title: `matrix ${executed}`,
              goal: "priority matrix",
              steps: [{ key: "s", title: "s", description: "s", acceptance: [] }],
            });
            ctx.db.query("UPDATE plans SET status = ? WHERE id = ?").run(status, plan.id);

            const numeric = Number(priority);
            const shouldSucceed = status === "draft" && Number.isFinite(numeric);
            let succeeded = false;

            if (transport === "cli") {
              const output: string[] = [];
              const argv = ["plan", "priority", plan.id, String(priority)];
              if (reason !== null) argv.push("--reason", reason);
              try {
                const code = await runCli(argv, {
                  conductor: ctx.conductor,
                  config: DEFAULT_CONFIG,
                  db: ctx.db,
                  out: (text) => output.push(text),
                  err: () => undefined,
                });
                succeeded = code === 0;
              } catch {
                succeeded = false;
              }
            } else {
              try {
                await callTool(ctx.conductor, "conductor_plan_priority", {
                  planId: plan.id,
                  priority,
                  reason,
                });
                succeeded = true;
              } catch {
                succeeded = false;
              }
            }

            expect(succeeded).toBe(shouldSucceed);
            const row = checkedRow(
              z.object({ priority: z.number(), priority_reason: z.string().nullable() }),
              ctx.db.query("SELECT priority, priority_reason FROM plans WHERE id = ?").get(plan.id),
            );
            if (!row) throw new Error("plan disappeared");
            if (shouldSucceed) {
              expect(row.priority).toBe(clamp(numeric));
              const expectedReason = transport === "cli" ? (reason === null ? null : reason) : reason ? reason : null;
              expect(row.priority_reason).toBe(expectedReason);
            } else {
              expect(row.priority).toBe(100);
              expect(row.priority_reason).toBeNull();
            }
            executed++;
          }
        }
      }
    }

    console.log(`{"cases":${executed},"unique":${seen.size}}`);
    expect(executed).toBe(500);
    expect(seen.size).toBe(500);
  });
});
