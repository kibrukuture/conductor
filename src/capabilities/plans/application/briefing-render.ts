import { latestFact, publishFact } from "#src/capabilities/facts/index.ts";
import { type BriefingHost, type BriefingInput, briefingInput } from "#src/capabilities/plans/application/briefing.ts";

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
