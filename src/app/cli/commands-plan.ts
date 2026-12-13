import { readFileSync } from "node:fs";
import { lintAcceptance } from "#src/agent/acceptance.ts";
import { createDraftPlan, parsePlanProposal } from "#src/agent/planner.ts";
import { instantiateTemplate } from "#src/agent/templates.ts";
import { deletePlanHard } from "#src/app/board-actions.ts";
import { type CliContext, findSessionId, type parseArgs, print } from "#src/app/cli/setup.ts";
import { acceptanceArg, stepInputsArg } from "#src/app/mcp/args.ts";

import { listApprovals } from "#src/capabilities/approvals/index.ts";

import { getPlan, getPlanSteps, listPlans } from "#src/capabilities/plans/index.ts";
import { repair } from "#src/capabilities/repairs/index.ts";
import { finishPlan, finishPortsFor, mainBranch } from "#src/capabilities/truth/index.ts";
import { blockStep, listBudgets, listTasks } from "#src/engine/domain.ts";
import { statusPlan } from "#src/engine/status-model.ts";

import { ConductorError, flag, oneOf, parseJson } from "#src/shared/core.ts";

const PLAN_STATUSES = ["draft", "awaiting_approval", "active", "paused", "blocked", "done", "cancelled"] as const;
const APPROVAL_STATUSES = ["pending", "approved", "denied", "expired", "cancelled"] as const;

export async function handlePlanCommand(
  ctx: CliContext,
  parsed: ReturnType<typeof parseArgs>,
  command: string,
  sub: string | undefined,
): Promise<number | null> {
  const { conductor } = ctx;
  switch (command) {
    case "plan": {
      if (sub === "create") {
        const stepsText = parsed.flags["steps-file"]
          ? readFileSync(String(parsed.flags["steps-file"]), "utf8")
          : String(parsed.flags["steps"] ?? "[]");
        const steps = stepInputsArg({ steps: parseJson(stepsText) }, "steps") ?? [];
        const finalCheck = parsed.flags["final-check-file"]
          ? acceptanceArg(
              { finalCheck: parseJson(readFileSync(String(parsed.flags["final-check-file"]), "utf8")) },
              "finalCheck",
            )
          : undefined;
        const plan = conductor.createPlan({
          sessionId: findSessionId(conductor, String(parsed.flags["session"])),
          title: String(parsed.flags["title"] ?? "Untitled plan"),
          goal: String(parsed.flags["goal"] ?? ""),
          steps,
          finalCheck,
        });
        print(plan, ctx.out);
        return 0;
      }
      if (sub === "turn") {
        const outcome = await conductor.proposePlan({
          sessionId: findSessionId(conductor, String(parsed.flags["session"])),
          goal: String(parsed.flags["goal"] ?? ""),
        });
        print(outcome, ctx.out);
        return 0;
      }
      if (sub === "new") {
        const template = String(parsed.flags["template"] ?? "");
        const vars: Record<string, string> = {};
        for (const pair of parsed.repeated["var"] ?? []) {
          const [key, ...rest] = pair.split("=");
          if (key) vars[key] = rest.join("=");
        }
        const instantiated = instantiateTemplate(template, vars);
        const plan = conductor.createPlan({
          sessionId: findSessionId(conductor, String(parsed.flags["session"])),
          title: instantiated.title,
          goal: instantiated.goal,
          steps: instantiated.steps,
          author: "template",
        });
        print(plan, ctx.out);
        return 0;
      }
      if (sub === "lint") {
        const file = parsed.flags["file"];
        if (!file) throw new ConductorError("invalid_input", "pass --file <proposal>");
        const proposal = parsePlanProposal(readFileSync(String(file), "utf8"));
        const lints = proposal.steps.map((step) => {
          const lint = lintAcceptance(step.acceptance);
          return { key: step.key, ok: lint.level === "ok", ...lint };
        });
        print(lints, ctx.out);
        return lints.some((entry) => !entry.ok) ? 1 : 0;
      }
      if (sub === "propose") {
        const file = parsed.flags["file"];
        if (!file) throw new ConductorError("invalid_input", "pass --file <proposal>");
        const proposal = parsePlanProposal(readFileSync(String(file), "utf8"));
        print(
          createDraftPlan(
            conductor.db,
            (input) => conductor.createPlan(input),
            findSessionId(conductor, String(parsed.flags["session"])),
            proposal,
          ),
          ctx.out,
        );
        return 0;
      }
      if (sub === "finish") {
        const planId = String(parsed.positionalArgs[2]);
        const finish = () =>
          finishPlan({
            db: conductor.db,
            planId,
            now: conductor.clock.now(),
            ...finishPortsFor(conductor.workspaceRoot),
            baseRef: mainBranch(conductor.workspaceRoot),
            isProven: (commit) => conductor.provenCommits.has(commit),
            waitMs: 15 * 60_000,
          });
        let outcome = await finish();
        // This process has not judged the commit yet, so the first try asked for the check.
        if (!outcome.merged && outcome.kind === "gate_not_passed" && (await conductor.runFinalGates()) > 0) {
          outcome = await finish();
        }
        print(outcome, ctx.out);
        return outcome.merged ? 0 : 1;
      }
      if (sub === "show") {
        const plan = getPlan(conductor.db, String(parsed.positionalArgs[2]));
        if (!plan) throw new ConductorError("not_found", `plan ${parsed.positionalArgs[2]}`);
        const planProjection = statusPlan(conductor.db, plan.id);
        if (!planProjection) throw new ConductorError("not_found", `plan view ${parsed.positionalArgs[2]}`);
        print({ plan, steps: getPlanSteps(conductor.db, plan.id), finish: planProjection.finish }, ctx.out);
        return 0;
      }
      if (sub === "delete") {
        const planId = String(parsed.positionalArgs[2]);
        const confirmTitle = flag(parsed.flags, "confirm") ?? "";
        print(deletePlanHard(conductor, planId, confirmTitle), ctx.out);
        return 0;
      }
      if (sub === "priority") {
        const planId = String(parsed.positionalArgs[2]);
        const raw = parsed.positionalArgs[3] ?? flag(parsed.flags, "priority");
        const priority = Number(raw);
        if (!Number.isFinite(priority)) {
          throw new ConductorError("invalid_input", "plan priority needs a number, lower runs first");
        }
        print(conductor.setPlanPriority(planId, priority, flag(parsed.flags, "reason") ?? null), ctx.out);
        return 0;
      }
      if (sub === "approve") {
        print(
          await conductor.approvePlan(String(parsed.positionalArgs[2]), "cli", flag(parsed.flags, "reason")),
          ctx.out,
        );
        return 0;
      }
      if (sub === "abandon") {
        print(conductor.abandonPlan(String(parsed.positionalArgs[2]), flag(parsed.flags, "reason")), ctx.out);
        return 0;
      }
      if (sub === "cancel") {
        print(conductor.cancelPlan(String(parsed.positionalArgs[2]), flag(parsed.flags, "reason")), ctx.out);
        return 0;
      }
      if (sub === "pause") {
        print(conductor.pausePlan(String(parsed.positionalArgs[2])), ctx.out);
        return 0;
      }
      if (sub === "resume") {
        print(conductor.resumePlan(String(parsed.positionalArgs[2])), ctx.out);
        return 0;
      }
      if (sub === "list") {
        const status = flag(parsed.flags, "status");
        print(listPlans(conductor.db, oneOf(status, PLAN_STATUSES)), ctx.out);
        return 0;
      }
      break;
    }
    case "step": {
      if (sub === "next") {
        const plans = parsed.flags["plan"]
          ? [getPlan(conductor.db, String(parsed.flags["plan"]))]
          : listPlans(conductor.db);
        for (const plan of plans) {
          if (!plan) continue;
          const step = getPlanSteps(conductor.db, plan.id).find(
            (s) => s.status === "ready" || s.status === "repairing",
          );
          if (step) {
            print(step, ctx.out);
            return 0;
          }
        }
        print(null, ctx.out);
        return 0;
      }
      if (sub === "done") {
        const entityId = String(parsed.positionalArgs[2] ?? "");
        const reason = typeof parsed.flags["reason"] === "string" ? parsed.flags["reason"] : "";
        const commit = typeof parsed.flags["commit"] === "string" ? parsed.flags["commit"] : "";
        const hasNoCommit = parsed.flags["no-commit"] === true;
        const outcome = repair(
          { db: conductor.db, now: conductor.clock.now() },
          {
            entity: "step",
            entityId,
            action: "complete",
            actor: "cli",
            reason,
            evidence: { ...(commit ? { commit } : {}), ...(hasNoCommit ? { no_commit: true } : {}) },
          },
        );
        print(outcome, ctx.out);
        return 0;
      }
      if (sub === "block") {
        print(
          blockStep(
            conductor.db,
            String(parsed.positionalArgs[2]),
            conductor.clock.now(),
            flag(parsed.flags, "reason"),
          ),
          ctx.out,
        );
        return 0;
      }
      if (sub === "start") {
        print({ started: await conductor.startStep(String(parsed.positionalArgs[2])) }, ctx.out);
        return 0;
      }
      break;
    }
    case "task": {
      if (sub === "list") {
        print(listTasks(conductor.db), ctx.out);
        return 0;
      }
      if (sub === "create") {
        const task = conductor.db
          .query(
            `INSERT INTO tasks (id, source, source_id, title, body, url, status, priority, dedupe_key, created_at, updated_at)
             VALUES (?, 'manual', ?, ?, ?, NULL, 'new', 0, ?, ?, ?)`,
          )
          .run(
            crypto.randomUUID(),
            String(parsed.flags["id"] ?? crypto.randomUUID()),
            String(parsed.flags["title"] ?? "Manual task"),
            flag(parsed.flags, "body") ?? null,
            `manual:${crypto.randomUUID()}`,
            conductor.clock.now(),
            conductor.clock.now(),
          );
        print({ created: task.changes === 1 }, ctx.out);
        return 0;
      }
      break;
    }
    case "approvals":
      {
        const status = flag(parsed.flags, "status");
        print(listApprovals(conductor.db, oneOf(status, APPROVAL_STATUSES)), ctx.out);
      }
      return 0;
    case "approve":
      print(await conductor.decide(String(sub), "approved", "cli", flag(parsed.flags, "reason")), ctx.out);
      return 0;
    case "deny":
      print(await conductor.decide(String(sub), "denied", "cli", flag(parsed.flags, "reason")), ctx.out);
      return 0;
    case "why": {
      const key = String(parsed.positionalArgs[1] ?? "");
      if (!key) throw new ConductorError("invalid_input", "pass a step key: conductor why <step>");
      print(await conductor.explainStep(key, parsed.flags["plan"] ? String(parsed.flags["plan"]) : undefined), ctx.out);
      return 0;
    }
    case "budget": {
      if (sub !== "set") {
        print(listBudgets(conductor.db), ctx.out);
        return 0;
      }
      const number = (flag: unknown) => (flag === undefined ? undefined : Number(flag));
      const scopeFlag = parsed.flags["scope"] === undefined ? undefined : String(parsed.flags["scope"]);
      if (scopeFlag !== undefined && scopeFlag !== "day" && scopeFlag !== "workspace" && scopeFlag !== "plan") {
        throw new ConductorError("invalid_input", "scope must be day, workspace or plan");
      }
      print(
        conductor.setBudget({
          scope: scopeFlag,
          scopeId: parsed.flags["scope-id"] ? String(parsed.flags["scope-id"]) : undefined,
          period: parsed.flags["period"] ? String(parsed.flags["period"]) : undefined,
          attempts: number(parsed.flags["attempts"]),
          tokens: number(parsed.flags["tokens"]),
          minutes: number(parsed.flags["minutes"]),
          concurrent: number(parsed.flags["concurrent"]),
          reason: String(parsed.flags["reason"] ?? ""),
          approvalToken: parsed.flags["approval-token"] ? String(parsed.flags["approval-token"]) : undefined,
        }),
        ctx.out,
      );
      return 0;
    }
  }
  return null;
}
