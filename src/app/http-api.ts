import { z } from "zod";
import { body, errorResponse, type HttpOptions, json } from "#src/app/http-support.ts";
import { stepInputsArg, stringArg } from "#src/app/mcp/args.ts";
import { listApprovals } from "#src/capabilities/approvals/index.ts";
import { listEvents } from "#src/capabilities/events/index.ts";
import { getPlan, getPlanSteps, getStep, listPlans } from "#src/capabilities/plans/index.ts";
import { repair } from "#src/capabilities/repairs/index.ts";
import { getSession, listSessions } from "#src/capabilities/sessions/index.ts";
import { blockStep, listBudgets, listTasks } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import { constantTimeEquals } from "#src/runtime/webhooks.ts";
import { ConductorError, mustExist, oneOf, parseJson, textOf, unknownList } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";

const handleApiRequestRowSchema = z.object({ integrity_check: z.string() });

const PLAN_STATUSES = ["draft", "awaiting_approval", "active", "paused", "blocked", "done", "cancelled"] as const;
const APPROVAL_STATUSES = ["pending", "approved", "denied", "expired", "cancelled"] as const;

export async function handleApiRequest(
  conductor: Conductor,
  req: Request,
  url: URL,
  parts: string[],
  method: string,
  token: string,
  options: Pick<HttpOptions, "maxBodyBytes">,
): Promise<Response> {
  const auth = req.headers.get("authorization");
  // Constant-time comparison: a bearer token must not leak through timing.
  if (!auth || !constantTimeEquals(auth, `Bearer ${token}`)) {
    return json({ error: { code: "unauthorized", message: "missing or invalid bearer token" } }, 401);
  }
  try {
    if (parts.length === 0 || (parts[0] === "health" && parts.length === 1 && method === "GET")) {
      const integrity = mustExist(
        checkedRow(handleApiRequestRowSchema, conductor.db.query("PRAGMA integrity_check").get()),
        "row",
      );
      return json({ ok: integrity.integrity_check === "ok", version: "0.1.0", daemon: conductor.ownerId });
    }
    if (parts[0] === "status" && parts.length === 1 && method === "GET") return json(conductor.status());
    if (parts[0] === "sessions") {
      if (parts.length === 1 && method === "GET") return json(listSessions(conductor.db));
      if (parts.length === 2 && method === "GET") {
        const session = getSession(conductor.db, parts[1] ?? "");
        if (!session) throw new ConductorError("not_found", `session ${parts[1]}`);
        return json({ ...session, reasons: unknownList(parseJson(session.classification_reasons_json)) });
      }
      if (parts.length === 3 && method === "POST") {
        const payload = await body(req, options.maxBodyBytes);
        const request = textOf(payload["request"]);
        if (parts[2] === "classify") return json(conductor.requestAttachment(parts[1] ?? "", request));
        if (parts[2] === "promote") return json(conductor.promote(parts[1] ?? "", request, "http"));
        if (parts[2] === "detach") {
          conductor.detachSession(parts[1] ?? "", "http");
          return json({ detached: true });
        }
      }
    }
    if (parts[0] === "plans") {
      if (parts.length === 1 && method === "GET") {
        const planStatus = url.searchParams.get("status");
        return json(listPlans(conductor.db, oneOf(planStatus, PLAN_STATUSES)));
      }
      if (parts.length === 1 && method === "POST") {
        const payload = await body(req, options.maxBodyBytes);
        return json(
          conductor.createPlan({
            sessionId: String(payload["sessionId"]),
            title: String(payload["title"]),
            goal: String(payload["goal"]),
            steps: stepInputsArg({ steps: payload["steps"] }, "steps") ?? [],
          }),
          201,
        );
      }
      if (parts.length === 2 && method === "GET") {
        const plan = getPlan(conductor.db, parts[1] ?? "");
        if (!plan) throw new ConductorError("not_found", `plan ${parts[1]}`);
        return json({ plan, steps: getPlanSteps(conductor.db, plan.id) });
      }
      if (parts.length === 3 && method === "POST") {
        const payload = await body(req, options.maxBodyBytes);
        if (parts[2] === "approve")
          return json(await conductor.approvePlan(parts[1] ?? "", textOf(payload["decidedBy"] ?? "http")));
        if (parts[2] === "pause") return json(conductor.pausePlan(parts[1] ?? ""));
        if (parts[2] === "resume") return json(conductor.resumePlan(parts[1] ?? ""));
        if (parts[2] === "submit") return json(conductor.submitPlan(parts[1] ?? ""));
      }
    }
    if (parts[0] === "steps") {
      if (parts.length === 1 && method === "GET") {
        const status = url.searchParams.get("status");
        const rows = status
          ? conductor.db.query("SELECT * FROM steps WHERE status = ? ORDER BY created_at").all(status)
          : conductor.db.query("SELECT * FROM steps ORDER BY created_at").all();
        return json(rows);
      }
      if (parts.length === 3 && method === "POST") {
        const payload = await body(req, options.maxBodyBytes);
        const step = getStep(conductor.db, parts[1] ?? "");
        if (!step) throw new ConductorError("not_found", `step ${parts[1]}`);
        if (parts[2] === "done") {
          const commit = stringArg(payload, "commit");
          return json(
            repair(
              { db: conductor.db, now: conductor.clock.now() },
              {
                entity: "step",
                entityId: step.id,
                action: "complete",
                actor: "http",
                reason: stringArg(payload, "reason") ?? "",
                evidence: {
                  ...(commit ? { commit } : {}),
                  ...(payload["noCommit"] === true ? { no_commit: true } : {}),
                },
              },
            ),
          );
        }
        if (parts[2] === "block") {
          return json(blockStep(conductor.db, step.id, conductor.clock.now(), stringArg(payload, "reason")));
        }
        if (parts[2] === "start") return json({ started: await conductor.startStep(step.id) });
        if (parts[2] === "unblock") return json(conductor.unblockStep(step.id));
      }
    }
    if (parts[0] === "approvals") {
      if (parts.length === 1 && method === "GET") {
        const approvalStatus = url.searchParams.get("status");
        return json(listApprovals(conductor.db, oneOf(approvalStatus, APPROVAL_STATUSES)));
      }
      if (parts.length === 3 && method === "POST") {
        const payload = await body(req, options.maxBodyBytes);
        const decision = parts[2] === "approve" ? "approved" : parts[2] === "deny" ? "denied" : null;
        if (!decision) throw new ConductorError("invalid_input", `unknown approval action ${parts[2]}`);
        return json(
          await conductor.decide(
            parts[1] ?? "",
            decision,
            textOf(payload["decidedBy"] ?? "http"),
            stringArg(payload, "reason"),
          ),
        );
      }
    }
    if (parts[0] === "budgets" && parts.length === 1 && method === "GET") return json(listBudgets(conductor.db));
    if (parts[0] === "events" && parts.length === 1 && method === "GET")
      return json(listEvents(conductor.db, Number(url.searchParams.get("limit") ?? 100)));
    if (parts[0] === "tasks" && parts.length === 1 && method === "GET") return json(listTasks(conductor.db));
    if (parts[0] === "stop" && parts.length === 1 && method === "POST") {
      const payload = await body(req, options.maxBodyBytes);
      conductor.stop(textOf(payload["reason"] ?? "http stop"), "http");
      return json({ stopped: true });
    }
    return json({ error: { code: "not_found", message: `no route for ${method} ${url.pathname}` } }, 404);
  } catch (error) {
    return errorResponse(error);
  }
}
