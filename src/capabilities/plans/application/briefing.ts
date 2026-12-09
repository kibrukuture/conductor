import type { Database } from "bun:sqlite";
import { latestFact, publishFact } from "#src/capabilities/facts/index.ts";
import { frontierInput } from "#src/capabilities/plans/application/graph/graph-frontier-input.ts";
import { listEdges } from "#src/capabilities/plans/application/graph/graph-store.ts";
import type { PlanEdge } from "#src/capabilities/plans/domain/plan-graph.ts";
import { getCampaign, getPlan, getPlanSteps, getSession } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

export interface BriefingHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
}

export interface BriefingLineage {
  readonly planId: string;
  readonly parentPlanId: string | null;
  readonly parentStepId: string | null;
  readonly campaignId: string | null;
  readonly campaignMode: string | null;
  readonly ancestors: readonly string[];
}

export interface BriefingAdmission {
  readonly waveId: string | null;
  readonly predecessors: readonly string[];
  readonly claims: readonly { surface: string; kind: string }[];
}

export interface BriefingSettled {
  readonly mergedPlanIds: readonly string[];
  readonly finishGapPlanIds: readonly string[];
}

export interface BriefingPeer {
  readonly planId: string;
  readonly status: string;
  readonly claims: readonly string[];
}

export interface BriefingAcceptance {
  readonly steps: readonly { key: string; acceptance: readonly unknown[] }[];
  readonly finalCheck: readonly unknown[];
}

export interface BriefingBudget {
  readonly planCount: number;
  readonly maxPlans: number;
  readonly dayTokens: number | null;
  readonly dayMinutes: number | null;
  readonly dayAttempts: number | null;
  readonly dayConcurrent: number | null;
}

export interface BriefingRepo {
  readonly workspaceRoot: string;
  readonly branch: string | null;
  readonly baseCommit: string | null;
}

export interface BriefingVerification {
  readonly repoGateCommand: string;
  readonly requireVisualEvidence: boolean;
  readonly requireResearchEvidence: boolean;
  readonly requireDogfood: boolean;
}

export interface BriefingGraph {
  readonly cohort: string | null;
  readonly priority: number;
  readonly depth: number;
  readonly predecessors: readonly string[];
  readonly successors: readonly string[];
}

export interface BriefingInput {
  readonly title: string;
  readonly contractKey: string | null;
  readonly lineage: BriefingLineage;
  readonly admission: BriefingAdmission;
  readonly settled: BriefingSettled;
  readonly peers: readonly BriefingPeer[];
  readonly acceptance: BriefingAcceptance;
  readonly budget: BriefingBudget;
  readonly deadline: { readonly at: number | null; readonly remainingMs: number | null };
  readonly repo: BriefingRepo;
  readonly verification: BriefingVerification;
  readonly graph: BriefingGraph;
}

function ancestorsOf(db: Database, planId: string): string[] {
  return rowsOf<{ id: string }>(
    db
      .query(
        `WITH RECURSIVE chain(id, parent_plan_id) AS (
           SELECT id, parent_plan_id FROM plans WHERE id = ?
           UNION ALL
           SELECT p.id, p.parent_plan_id FROM plans p JOIN chain c ON p.id = c.parent_plan_id
         )
         SELECT id FROM chain WHERE id != ? ORDER BY id`,
      )
      .all(planId, planId),
  ).map((entry) => entry.id);
}

function depthOf(planId: string, edges: readonly PlanEdge[], seen = new Set<string>()): number {
  if (seen.has(planId)) return 0;
  seen.add(planId);
  const dependencies = edges.filter((edge) => edge.fromPlanId === planId).map((edge) => edge.toPlanId);
  return dependencies.length === 0 ? 0 : 1 + Math.max(...dependencies.map((id) => depthOf(id, edges, seen)));
}

function peersOf(db: Database, planId: string, workspaceId: string): BriefingPeer[] {
  const plans = rowsOf<{ id: string; status: string }>(
    db
      .query(
        `SELECT p.id, p.status FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ? AND p.id != ? AND p.status IN ('active','paused')
         ORDER BY p.created_at ASC, p.id ASC`,
      )
      .all(workspaceId, planId),
  );
  return plans.map((peer) => ({
    planId: peer.id,
    status: peer.status,
    claims: rowsOf<{ surface: string }>(
      db
        .query("SELECT surface FROM plan_claims WHERE plan_id = ? AND released_at IS NULL ORDER BY surface")
        .all(peer.id),
    ).map((claim) => claim.surface),
  }));
}

function dayBudgetOf(db: Database, workspaceId: string, now: number) {
  const period = new Date(now).toISOString().slice(0, 10);
  return rowOf<{
    max_tokens: number | null;
    max_minutes: number | null;
    max_attempts: number | null;
    max_concurrent: number | null;
  }>(
    db
      .query(
        `SELECT max_tokens, max_minutes, max_attempts, max_concurrent FROM budgets
         WHERE scope = 'day' AND scope_id = ? AND period = ?`,
      )
      .get(workspaceId, period),
  );
}

/** Everything a newborn seat needs, each field read from a durable row. */
export function briefingInput(host: BriefingHost, planId: string): BriefingInput | null {
  const plan = getPlan(host.db, planId);
  if (!plan) return null;
  const session = getSession(host.db, plan.session_id);
  if (!session) return null;
  const campaignId =
    rowOf<{ campaign_id: string | null }>(host.db.query("SELECT campaign_id FROM plans WHERE id = ?").get(planId))
      ?.campaign_id ?? null;
  const campaign = campaignId ? getCampaign(host.db, campaignId) : null;
  const workspace = rowOf<{ root_path: string }>(
    host.db.query("SELECT root_path FROM workspaces WHERE id = ?").get(session.workspace_id),
  );
  const edges = campaignId ? listEdges(host.db, campaignId) : [];
  const dependencyEdges = edges.filter((edge) => edge.fromPlanId === planId && edge.kind === "depends_on");
  const campaignFrontier = campaignId ? frontierInput(host.db, campaignId) : null;
  const claims = rowsOf<{ surface: string; kind: string }>(
    host.db
      .query("SELECT surface, kind FROM plan_claims WHERE plan_id = ? AND released_at IS NULL ORDER BY surface")
      .all(planId),
  );
  const wave = rowOf<{ wave_id: string }>(
    host.db
      .query("SELECT wave_id FROM plan_admissions WHERE plan_id = ? ORDER BY admitted_at DESC LIMIT 1")
      .get(planId),
  );
  const graphRow = rowOf<{ cohort: string | null; graph_priority: number }>(
    host.db.query("SELECT cohort, graph_priority FROM plans WHERE id = ?").get(planId),
  );
  const budget = dayBudgetOf(host.db, session.workspace_id, host.now);

  return {
    title: plan.title,
    contractKey: plan.contract_key,
    lineage: {
      planId,
      parentPlanId: plan.parent_plan_id,
      parentStepId: plan.parent_step_id,
      campaignId,
      campaignMode: campaign?.mode ?? null,
      ancestors: ancestorsOf(host.db, planId),
    },
    admission: {
      waveId: wave?.wave_id ?? null,
      predecessors: dependencyEdges.map((edge) => edge.toPlanId),
      claims,
    },
    settled: {
      mergedPlanIds: campaignFrontier?.mergedPlanIds ?? [],
      finishGapPlanIds: campaignFrontier?.finishGaps ?? [],
    },
    peers: peersOf(host.db, planId, session.workspace_id),
    acceptance: {
      steps: getPlanSteps(host.db, planId).map((step) => ({
        key: step.key,
        acceptance: parseJson<unknown[]>(step.acceptance_json, []),
      })),
      finalCheck: parseJson<unknown[]>(plan.final_check_json, []),
    },
    budget: {
      planCount: campaign?.plan_count ?? 0,
      maxPlans: campaign?.max_plans ?? 0,
      dayTokens: budget?.max_tokens ?? null,
      dayMinutes: budget?.max_minutes ?? null,
      dayAttempts: budget?.max_attempts ?? null,
      dayConcurrent: budget?.max_concurrent ?? null,
    },
    deadline: {
      at: campaign?.deadline_at ?? null,
      remainingMs:
        campaign?.deadline_at === null || campaign?.deadline_at === undefined
          ? null
          : Math.max(0, campaign.deadline_at - host.now),
    },
    repo: {
      workspaceRoot: workspace?.root_path ?? "",
      branch: plan.branch,
      baseCommit: plan.base_commit,
    },
    verification: {
      repoGateCommand: host.config.policy.repoGateCommand,
      requireVisualEvidence: host.config.policy.requireVisualEvidence,
      requireResearchEvidence: host.config.policy.requireResearchEvidence,
      requireDogfood: host.config.policy.requireDogfood,
    },
    graph: {
      cohort: graphRow?.cohort ?? null,
      priority: graphRow?.graph_priority ?? 0,
      depth: depthOf(planId, edges),
      predecessors: dependencyEdges.map((edge) => edge.toPlanId),
      successors: edges
        .filter((edge) => edge.toPlanId === planId && edge.kind === "depends_on")
        .map((edge) => edge.fromPlanId),
    },
  };
}

/** The first message a new seat receives. The first line names the contract. */
export function renderBriefing(input: BriefingInput): string {
  const stepList = input.acceptance.steps.map((step) => step.key).join(", ") || "none";
  const peerList =
    input.peers
      .map((peer) => `${peer.planId} (${peer.status}${peer.claims.length > 0 ? `: ${peer.claims.join(", ")}` : ""})`)
      .join("; ") || "none";
  const claimList = input.admission.claims.map((claim) => claim.surface).join(", ") || "none";
  const mergedPlanList = input.settled.mergedPlanIds.join(", ") || "none";
  const gaps = input.settled.finishGapPlanIds.join(", ") || "none";
  const deadlineLine = input.deadline.at === null ? "none" : new Date(input.deadline.at).toISOString();
  return [
    `Contract: ${input.title}`,
    `Where am I: plan ${input.lineage.planId}, campaign ${input.lineage.campaignId ?? "none"}, cohort ${
      input.graph.cohort ?? "default"
    }, depth ${input.graph.depth}`,
    `What is mine: steps ${stepList}; claims ${claimList}`,
    `What is done: merged ${mergedPlanList}; finish gaps ${gaps}`,
    `Who else is working: ${peerList}`,
    `How to report: publish a fact with the acceptance result and its evidence`,
    `Acceptance: steps ${stepList}; final checks ${input.acceptance.finalCheck.length}`,
    `Budget: ${input.budget.planCount}/${input.budget.maxPlans} plans; day tokens ${
      input.budget.dayTokens ?? "none"
    }, minutes ${input.budget.dayMinutes ?? "none"}, attempts ${input.budget.dayAttempts ?? "none"}, concurrent ${
      input.budget.dayConcurrent ?? "none"
    }`,
    `Deadline: ${deadlineLine}`,
    `Repo: ${input.repo.workspaceRoot}; branch ${input.repo.branch ?? "none"}; base ${input.repo.baseCommit ?? "none"}`,
    `Verification: ${input.verification.repoGateCommand}; visual ${input.verification.requireVisualEvidence}, research ${
      input.verification.requireResearchEvidence
    }, dogfood ${input.verification.requireDogfood}`,
    `Graph: predecessors ${input.graph.predecessors.join(", ") || "none"}; successors ${
      input.graph.successors.join(", ") || "none"
    }`,
  ].join("\n");
}

export interface BriefingVersion {
  readonly version: number;
  readonly text: string;
  readonly title: string;
  readonly contractKey: string | null;
}

/**
 * Persists the rendered briefing as a versioned fact. The same text reuses the
 * existing version; a changed text appends the next one and never drops the
 * old rows.
 */
export function publishBriefing(host: BriefingHost, planId: string): BriefingVersion | null {
  const input = briefingInput(host, planId);
  if (!input) return null;
  const text = renderBriefing(input);
  const previous = latestFact(host.db, { author: "briefing", subject: planId });
  if (previous && previous.claim === text) {
    return { version: previous.version, text, title: input.title, contractKey: input.contractKey };
  }
  const fact = publishFact(host.db, {
    author: "briefing",
    scope: "node",
    subject: planId,
    claim: text,
    evidence: [{ kind: "briefing", planId }],
    version: (previous?.version ?? 0) + 1,
    now: host.now,
  });
  return { version: fact.version, text, title: input.title, contractKey: input.contractKey };
}
