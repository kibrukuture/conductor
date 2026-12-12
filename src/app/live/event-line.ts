import type { Database } from "bun:sqlite";
import { z } from "zod";
import { checkedRows, jsonOrNull } from "#src/shared/schema.ts";

/** One thing that happened, in words the owner reads. */
export interface EventLine {
  readonly at: number;
  readonly kind: "good" | "bad" | "info";
  readonly text: string;
}

const eventRowSchema = z.object({
  action: z.string(),
  after_json: z.string().nullable(),
  at: z.number(),
  title: z.string().nullable(),
});
type EventRow = z.infer<typeof eventRowSchema>;

const detailSchema = z.object({
  hasPassed: z.boolean().optional(),
  error: z.string().optional(),
  summary: z.string().optional(),
  paths: z.array(z.string()).optional(),
});
type EventDetail = z.infer<typeof detailSchema>;

type LineWriter = (step: string, detail: EventDetail) => Omit<EventLine, "at"> | null;

const plainText = (text: string) => ({ kind: "info", text }) as const;
const goodText = (text: string) => ({ kind: "good", text }) as const;
const badText = (text: string) => ({ kind: "bad", text }) as const;

/** Every recorded action worth telling, and how to say it. */
const LINE_WRITERS: Readonly<Record<string, LineWriter>> = {
  "plan.activated": () => plainText("The plan is ready; work starts"),
  "planning.failed": (_step, { error }) =>
    badText(`Planning did not work: ${error ?? "no reason given"}. Trying again`),
  "step.verified": (step, { hasPassed }) => (hasPassed ? goodText(`${step}: all checks passed`) : null),
  "step.escalated": (step) => plainText(`${step}: trying harder`),
  "step.blocked": (step) => badText(`${step}: stuck; looking for another way`),
  "gate.change_refused": (_step, { paths }) =>
    badText(`Refused a change to ${paths?.join(", ") ?? "a protected file"}`),
  "plan.final_check_passed": () => goodText("The whole project passed Conductor's rules"),
  "plan.final_check_repair_requested": (_step, { summary }) => {
    const count = /(\d+) findings?/.exec(summary ?? "")?.[1];
    return badText(`Final check: ${count ? `${count} rule problems` : "a check failed"}; sent back to be fixed`);
  },
  "plan.finish_merged": () => goodText("Merged into your project"),
  "session.connection_lost": () => badText("Lost the agent; trying again by itself"),
  "session.reconnected": () => goodText("The agent is back"),
};

const EVENT_LIMIT = 12;

/** The latest events of one plan, oldest first, with what happened to the project meanwhile. */
export function readEventLines(
  db: Database,
  request: { readonly planId: string | null; readonly since: number },
): EventLine[] {
  const actions = Object.keys(LINE_WRITERS);
  const rows = checkedRows(
    eventRowSchema,
    db
      .query(
        `SELECT a.action, a.after_json, a.at, s.title FROM audit_log a
         LEFT JOIN steps s ON a.entity_type = 'step' AND s.id = a.entity_id
         WHERE a.at >= ? AND a.action IN (${actions.map(() => "?").join(",")})
           AND (a.entity_type NOT IN ('step','plan') OR s.plan_id = ? OR a.entity_id = ?)
         ORDER BY a.at DESC, a.rowid DESC LIMIT ${EVENT_LIMIT}`,
      )
      .all(request.since, ...actions, request.planId, request.planId),
  );
  return rows.flatMap((row) => eventLine(row) ?? []).toReversed();
}

function eventLine(row: EventRow): EventLine | null {
  const line = LINE_WRITERS[row.action]?.(row.title ?? "A step", jsonOrNull(detailSchema, row.after_json) ?? {});
  return line ? { ...line, at: row.at } : null;
}
