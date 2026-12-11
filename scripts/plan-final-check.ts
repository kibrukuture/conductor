import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { defaultDatabasePath } from "#src/shared/state-dir.ts";

/**
 * Plan final checks are unit and integration only. A real browser or CUA proof
 * is an explicit step in the plan that changes those areas, never a final check.
 */

export interface PlanStepAudit {
  readonly planId: string;
  readonly title: string;
  readonly description: string;
  readonly acceptanceJson: string;
}

export interface PlanAudit {
  readonly id: string;
  readonly status: string;
  readonly finalCheckJson: string | null;
  readonly steps: readonly PlanStepAudit[];
}

const BROWSER_TOKENS = [
  "browser-dogfood",
  "browser-doctor",
  "browser-proof",
  "proof:browser",
  "playwright",
  "chromium",
  "computer-sandbox",
  "computer-feedback",
  "CONDUCTOR_BROWSER_PROOF",
];

const AREA_TOKENS = ["browser", "cua", "computer", "sandbox", "playwright", "chromium", "runtime", "provider"];
const PROOF_TOKEN = "proof:browser";

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

function commandsOf(finalCheckJson: string | null): string[] {
  if (!finalCheckJson) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(finalCheckJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(isRecord)
    .filter((criterion) => criterion["kind"] === "command")
    .map((criterion) => (typeof criterion["command"] === "string" ? criterion["command"] : ""))
    .filter((command) => command.length > 0);
}

export function refusedBrowserCommands(finalCheckJson: string | null): string[] {
  return commandsOf(finalCheckJson).filter((command) =>
    BROWSER_TOKENS.some((token) => command.includes(token)),
  );
}

function changesProofArea(steps: readonly PlanStepAudit[]): boolean {
  return steps.some((step) => {
    const text = `${step.title} ${step.description}`.toLowerCase();
    return AREA_TOKENS.some((token) => new RegExp(`\\b${token}\\b`).test(text));
  });
}

function hasProofStep(steps: readonly PlanStepAudit[]): boolean {
  return steps.some((step) => step.acceptanceJson.includes(PROOF_TOKEN));
}

/** Active plans that touch a proof area must carry an explicit proof step. */
export function missingProofPlans(plans: readonly PlanAudit[]): string[] {
  return plans
    .filter((plan) => plan.status === "active")
    .filter((plan) => changesProofArea(plan.steps))
    .filter((plan) => !hasProofStep(plan.steps))
    .map((plan) => plan.id);
}

export function auditPlans(plans: readonly PlanAudit[]): { refused: string[]; missingProof: string[] } {
  const refused = plans.flatMap((plan) =>
    refusedBrowserCommands(plan.finalCheckJson).map((command) => `${plan.id}: ${command}`),
  );
  return { refused, missingProof: missingProofPlans(plans) };
}

function readPlans(db: Database): PlanAudit[] {
  const plans = db
    .query("SELECT id, status, final_check_json FROM plans ORDER BY created_at")
    .all()
    .filter(isRecord)
    .map((plan) => ({
      id: typeof plan["id"] === "string" ? plan["id"] : "",
      status: typeof plan["status"] === "string" ? plan["status"] : "",
      finalCheckJson: typeof plan["final_check_json"] === "string" ? plan["final_check_json"] : null,
    }))
    .filter((plan) => plan.id.length > 0);
  const stepsByPlan = new Map<string, PlanStepAudit[]>();
  for (const plan of plans) {
    const steps = db
      .query(
        `SELECT title, description, acceptance_json FROM steps
         WHERE plan_id = ? AND plan_version = (SELECT version FROM plans WHERE id = ?)`,
      )
      .all(plan.id, plan.id)
      .filter(isRecord)
      .map((step) => ({
        planId: plan.id,
        title: typeof step["title"] === "string" ? step["title"] : "",
        description: typeof step["description"] === "string" ? step["description"] : "",
        acceptanceJson: typeof step["acceptance_json"] === "string" ? step["acceptance_json"] : "",
      }));
    stepsByPlan.set(plan.id, steps);
  }
  return plans.map((plan) => ({ ...plan, steps: stepsByPlan.get(plan.id) ?? [] }));
}

function openDatabase(): Database {
  const path = process.env["CONDUCTOR_DB"]?.trim() || defaultDatabasePath(process.cwd());
  if (!existsSync(path)) throw new Error(`plan database not found: ${path}`);
  return new Database(path, { readonly: true });
}

const FIXTURE_BROWSER = JSON.stringify([
  { kind: "command", command: "bun test test/browser-dogfood.test.ts" },
]);

function main(argv: readonly string[]): number {
  if (argv.includes("--fixture")) {
    const name = argv[argv.indexOf("--fixture") + 1];
    if (name !== "browser") {
      console.error(`unknown fixture ${name}`);
      return 1;
    }
    const refused = refusedBrowserCommands(FIXTURE_BROWSER);
    if (refused.length === 0) {
      console.error("the browser fixture was not refused");
      return 1;
    }
    console.error(`refused browser final check: ${refused.join(", ")}`);
    return 1;
  }

  const db = openDatabase();
  try {
    const outcome = auditPlans(readPlans(db));
    if (outcome.refused.length > 0 || outcome.missingProof.length > 0) {
      for (const entry of outcome.refused) console.error(`refused browser final check: ${entry}`);
      for (const planId of outcome.missingProof) console.error(`plan ${planId} changes a proof area without a proof step`);
      return 1;
    }
    console.log("plan final checks are default-only");
    return 0;
  } finally {
    db.close();
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
