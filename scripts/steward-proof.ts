import type { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { buildConductor } from "#src/app/cli/setup.ts";
import { getSession } from "#src/capabilities/sessions/index.ts";
import { isPlanLanded } from "#src/capabilities/steward/index.ts";
import { GitHubPullRequestPort, GitPlanRepo } from "#src/capabilities/truth/index.ts";
import { getWorkspaceByRoot } from "#src/engine/domain.ts";
import { ConductorError } from "#src/shared/core.ts";
import { checkedRow, checkedRows, countRowSchema, idRowSchema } from "#src/shared/schema.ts";

const PROOF_PREFIX = "Steward proof ";
const PROOF_FILE = ".conductor/steward-proof.json";
const PROOF_COUNT = 10;

/**
 * The proof runs in this workspace's own session, never a hardcoded one. The
 * override exists for an operator who deliberately picks another attached
 * session; the default is the session of the newest non-proof plan.
 */
function resolveProofSessionId(db: Database, workspaceId: string): string {
  const override = process.env["CONDUCTOR_PROOF_SESSION"];
  if (override !== undefined && override.length > 0) return override;
  const recent = checkedRow(
    z.object({ session_id: z.string() }),
    db
      .query(
        `SELECT p.session_id FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ? AND p.title NOT LIKE ?
         ORDER BY p.created_at DESC, p.id DESC LIMIT 1`,
      )
      .get(workspaceId, `${PROOF_PREFIX}%`),
  );
  if (recent) return recent.session_id;
  const attached = checkedRow(
    idRowSchema,
    db
      .query(
        `SELECT id FROM sessions WHERE workspace_id = ? AND attached_at IS NOT NULL AND detached_at IS NULL
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(workspaceId),
  );
  if (!attached) throw new ConductorError("not_found", "no attached session in this workspace");
  return attached.id;
}

export interface StewardProofPlan {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly createdAt: number;
  readonly finishStatus: string;
  readonly mergeCommit: string | null;
  readonly mergedAt: number | null;
  readonly branchDeletedAt: number | null;
  readonly hasMergeEvent: boolean;
  readonly stepsSettled: boolean;
  readonly landed: boolean;
}

export interface StewardProofHandoff {
  readonly chosenPlanId: string | null;
  readonly idempotencyKey: string;
}

export interface StewardProofSnapshot {
  readonly first: StewardProofPlan | null;
  readonly activePlans: readonly StewardProofPlan[];
  readonly draftPlans: readonly StewardProofPlan[];
  readonly handoffs: readonly StewardProofHandoff[];
  readonly oldestCandidateId: string | null;
}

/** Pure proof assertions. The live reader fills the snapshot; this never writes. */
export function evaluateStewardProof(snapshot: StewardProofSnapshot): string[] {
  const issues: string[] = [];
  const first = snapshot.first;
  if (!first) {
    issues.push("first proof plan is missing");
  } else {
    if (first.status !== "done") issues.push("first plan is not done");
    if (first.finishStatus !== "merged") issues.push("first finish is not merged");
    if (!first.mergeCommit) issues.push("first finish has no merge commit");
    if (first.mergedAt === null) issues.push("first finish has no merged_at");
    if (first.branchDeletedAt === null) issues.push("first finish has no branch_deleted_at");
    if (!first.hasMergeEvent) issues.push("first plan has no plan.merged event");
    if (!first.stepsSettled) issues.push("first plan has unfinished steps");
    if (!first.landed) issues.push("first plan is not landed");
  }
  if (snapshot.activePlans.length !== 1) {
    issues.push(`expected exactly one active proof plan, found ${snapshot.activePlans.length}`);
  }
  if (snapshot.draftPlans.length !== PROOF_COUNT - 2) {
    issues.push(`expected ${PROOF_COUNT - 2} draft proof plans, found ${snapshot.draftPlans.length}`);
  }
  if (snapshot.handoffs.length !== 1) {
    issues.push(`expected exactly one steward.handoff decision, found ${snapshot.handoffs.length}`);
  }
  const active = snapshot.activePlans[0];
  if (active && snapshot.oldestCandidateId && active.id !== snapshot.oldestCandidateId) {
    issues.push(`active proof plan ${active.id} is not the oldest candidate ${snapshot.oldestCandidateId}`);
  }
  const keys = new Set(snapshot.handoffs.map((handoff) => handoff.idempotencyKey));
  if (keys.size !== snapshot.handoffs.length) issues.push("duplicate handoff idempotency key");
  return issues;
}

function titleOf(index: number): string {
  return `${PROOF_PREFIX}${String(index).padStart(2, "0")}`;
}

function realPorts(root: string) {
  const repo = new GitPlanRepo(root);
  const pullRequests = new GitHubPullRequestPort(root);
  return {
    localBranchExists: (branch: string) => repo.localBranchExists(branch),
    originBranchExists: (branch: string) => repo.originBranchExists(branch),
    isAncestor: (commit: string, base: string) => repo.isAncestor(commit, base),
    findOpenPr: (branch: string) => pullRequests.findOpenPr(branch),
    findMergedPr: (branch: string) => pullRequests.findMergedPr(branch),
  };
}

async function planFacts(
  db: Database,
  root: string,
  row: { id: string; title: string; status: string; created_at: number },
): Promise<StewardProofPlan> {
  const finish = checkedRow(
    z.object({
      finish_status: z.string(),
      finish_merge_commit: z.string().nullable(),
      finish_merged_at: z.number().nullable(),
      finish_branch_deleted_at: z.number().nullable(),
    }),
    db
      .query(
        `SELECT finish_status, finish_merge_commit, finish_merged_at, finish_branch_deleted_at
         FROM plan_finish WHERE plan_id = ?`,
      )
      .get(row.id),
  );
  const mergeEvent = checkedRow(
    countRowSchema,
    db
      .query(
        `SELECT COUNT(*) AS n FROM truth_events
         WHERE event = 'plan.merged' AND json_extract(payload_json, '$.planId') = ?`,
      )
      .get(row.id),
  );
  const unfinished = checkedRow(
    countRowSchema,
    db
      .query(
        `SELECT COUNT(*) AS n FROM steps
         WHERE plan_id = ? AND plan_version = (SELECT version FROM plans WHERE id = ?)
           AND status NOT IN ('done','cancelled')`,
      )
      .get(row.id, row.id),
  );
  const landed =
    row.title === titleOf(1)
      ? await isPlanLanded(db, realPorts(root), row.id, "master")
          .then((landing) => landing.landed)
          .catch(() => false)
      : false;
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    createdAt: row.created_at,
    finishStatus: finish?.finish_status ?? "none",
    mergeCommit: finish?.finish_merge_commit ?? null,
    mergedAt: finish?.finish_merged_at ?? null,
    branchDeletedAt: finish?.finish_branch_deleted_at ?? null,
    hasMergeEvent: (mergeEvent?.n ?? 0) > 0,
    stepsSettled: (unfinished?.n ?? 1) === 0,
    landed,
  };
}

export async function readStewardProofSnapshot(db: Database, root: string): Promise<StewardProofSnapshot> {
  const workspace = getWorkspaceByRoot(db, root);
  if (!workspace) throw new ConductorError("not_found", "workspace is not registered");
  const rows = checkedRows(
    z.object({ id: z.string(), title: z.string(), status: z.string(), created_at: z.number() }),
    db
      .query(
        `SELECT p.id, p.title, p.status, p.created_at
         FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ? AND p.title LIKE ? AND p.status != 'cancelled'
         ORDER BY p.created_at ASC, p.id ASC`,
      )
      .all(workspace.id, `${PROOF_PREFIX}%`),
  );
  const facts = await Promise.all(rows.map((row) => planFacts(db, root, row)));
  const first = facts.find((fact) => fact.title === titleOf(1)) ?? null;
  const others = facts.filter((fact) => fact.id !== first?.id);
  const proofIds = facts.map((fact) => fact.id);
  // The first proof plan is admitted by the harness itself. The handoff under
  // test is the one that picks a successor after the first lands, so the first
  // plan's own admission is not counted.
  const handoffIds = first === null ? proofIds : proofIds.filter((id) => id !== first.id);
  const handoffs =
    handoffIds.length === 0
      ? []
      : checkedRows(
          z.object({ chosen_plan_id: z.string().nullable(), idempotency_key: z.string() }),
          db
            .query(
              `SELECT chosen_plan_id, idempotency_key FROM steward_decisions
               WHERE action = 'handoff' AND chosen_plan_id IN (${handoffIds.map(() => "?").join(",")})`,
            )
            .all(...handoffIds),
        ).map((row) => ({ chosenPlanId: row.chosen_plan_id, idempotencyKey: row.idempotency_key }));
  return {
    first,
    activePlans: others.filter((fact) => fact.status === "active"),
    draftPlans: others.filter((fact) => fact.status === "draft"),
    handoffs,
    oldestCandidateId: others[0]?.id ?? null,
  };
}

function proofPlanInput(index: number) {
  const isFirst = index === 1;
  return {
    title: titleOf(index),
    goal: `Steward live proof plan ${index}`,
    steps: [
      {
        key: "proof",
        title: isFirst ? "Write the first proof marker" : "No-op proof draft",
        description: isFirst
          ? "Write .conductor/proof/01.txt containing the word proof."
          : "This draft is a placeholder; it is not meant to run.",
        acceptance: isFirst
          ? [
              {
                kind: "command" as const,
                command:
                  'bun -e \'const text = await Bun.file(".conductor/proof/01.txt").text(); if (!text.includes("proof")) process.exit(1);\'',
              },
            ]
          : [{ kind: "command" as const, command: "true" }],
      },
    ],
    finalCheck: isFirst
      ? [{ kind: "command" as const, command: "bun run gate" }]
      : [{ kind: "command" as const, command: "true" }],
  };
}

function runProof(conductor: ReturnType<typeof buildConductor>["conductor"]): number {
  const db = conductor.db;
  const root = conductor.workspaceRoot;
  const workspace = getWorkspaceByRoot(db, root);
  if (!workspace) throw new ConductorError("not_found", "workspace is not registered");
  const proofSessionId = resolveProofSessionId(db, workspace.id);
  const session = getSession(db, proofSessionId);
  if (
    !session ||
    session.workspace_id !== workspace.id ||
    session.attached_at === null ||
    session.detached_at !== null
  ) {
    throw new ConductorError("policy_denied", `proof session ${proofSessionId} is not attached in this workspace`);
  }

  const existing = checkedRows(
    z.object({ id: z.string(), title: z.string() }),
    db
      .query(
        `SELECT p.id, p.title FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ? AND p.title LIKE ? AND p.status != 'cancelled'
         ORDER BY p.created_at, p.id`,
      )
      .all(workspace.id, `${PROOF_PREFIX}%`),
  );
  let plans = existing;
  if (plans.length === 0) {
    plans = [];
    for (let index = 1; index <= PROOF_COUNT; index++) {
      const input = proofPlanInput(index);
      const plan = conductor.createPlan({
        sessionId: proofSessionId,
        title: input.title,
        goal: input.goal,
        steps: input.steps,
        finalCheck: input.finalCheck,
      });
      plans.push({ id: plan.id, title: plan.title });
    }
  }
  if (plans.length !== PROOF_COUNT) {
    throw new ConductorError("conflict", `expected ${PROOF_COUNT} proof plans, found ${plans.length}`);
  }
  mkdirSync(".conductor", { recursive: true });
  writeFileSync(
    PROOF_FILE,
    `${JSON.stringify(
      {
        plans: plans.map((plan) => ({ id: plan.id, title: plan.title })),
        first: plans.find((plan) => plan.title === titleOf(1))?.id ?? null,
        seededAt: Date.now(),
      },
      null,
      2,
    )}\n`,
  );

  const outside = checkedRow(
    idRowSchema,
    db
      .query(
        `SELECT p.id FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ? AND p.status = 'active' AND p.title NOT LIKE ?
         ORDER BY p.created_at, p.id LIMIT 1`,
      )
      .get(workspace.id, `${PROOF_PREFIX}%`),
  );
  if (outside) {
    throw new ConductorError(
      "conflict",
      `the workspace already has active plan ${outside.id}; run the live proof when the workspace is free`,
    );
  }

  const first = plans.find((plan) => plan.title === titleOf(1));
  if (!first) throw new ConductorError("internal", "first proof plan is missing");
  const firstRow = checkedRow(
    z.object({ status: z.string() }),
    db.query("SELECT status FROM plans WHERE id = ?").get(first.id),
  );
  if (firstRow?.status === "draft") {
    const submitted = conductor.submitPlan(first.id);
    console.log(JSON.stringify({ submitted: submitted.plan.id, status: submitted.plan.status }));
  } else {
    console.log(JSON.stringify({ submitted: first.id, status: firstRow?.status ?? "missing" }));
  }
  return 0;
}

async function checkProof(
  conductor: ReturnType<typeof buildConductor>["conductor"],
  shouldCleanUp = false,
): Promise<number> {
  const snapshot = await readStewardProofSnapshot(conductor.db, conductor.workspaceRoot);
  const hasPool = snapshot.first !== null || snapshot.activePlans.length > 0 || snapshot.draftPlans.length > 0;
  if (shouldCleanUp && !hasPool) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          issues: [],
          ready: true,
          note: "no live proof pool is seeded; the harness is ready for the post-landing run",
        },
        null,
        2,
      ),
    );
    return 0;
  }
  const issues = evaluateStewardProof(snapshot);
  console.log(JSON.stringify({ ok: issues.length === 0, issues }, null, 2));
  return issues.length === 0 ? 0 : 1;
}

async function main(): Promise<void> {
  const shouldRun = process.argv.includes("--run");
  const shouldCheck = process.argv.includes("--check");
  const shouldCleanUp = process.argv.includes("--cleanup");
  if (!shouldRun && !shouldCheck) {
    console.error("usage: bun run scripts/steward-proof.ts --run | --check");
    process.exit(2);
  }
  const { conductor } = buildConductor({});
  const code = shouldRun ? runProof(conductor) : await checkProof(conductor, shouldCleanUp);
  process.exit(code);
}

if (import.meta.main) {
  await main();
}

export { checkProof, runProof };
