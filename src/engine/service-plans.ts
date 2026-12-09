import type { Classification } from "#src/agent/classifier.ts";
import * as approvalFlow from "#src/capabilities/approvals/index.ts";
import type { CampaignRow, CampaignStatus } from "#src/capabilities/campaigns/index.ts";
import * as campaignLifecycle from "#src/capabilities/campaigns/index.ts";
import type { EventRow, EventStream } from "#src/capabilities/events/index.ts";
import * as eventLifecycle from "#src/capabilities/events/index.ts";
import type { PlanRow, StepInput, StepRow } from "#src/capabilities/plans/index.ts";
import * as planLifecycle from "#src/capabilities/plans/index.ts";
import { pollRuntime } from "#src/capabilities/runs/index.ts";
import type { SessionMode, SessionRow } from "#src/capabilities/sessions/index.ts";
import * as sessionAttachment from "#src/capabilities/sessions/index.ts";
import type { ApprovalRow, getWorkspace } from "#src/engine/domain.ts";
import { ServiceModels } from "#src/engine/service-models.ts";
import type { NormalizedEvent } from "#src/runtime/integrations.ts";
import type { Notifier } from "#src/runtime/notify.ts";
import type { RuntimeEvent } from "#src/runtime/runtime.ts";

export abstract class ServicePlans extends ServiceModels {
  declare readonly notifiers: Notifier[];
  declare readonly handlers: Record<string, (event: EventRow, now: number) => void>;
  declare readonly eventStream: EventStream;
  async proposePlan(input: Parameters<typeof planLifecycle.proposePlan>[1]): Promise<{
    requestId: string;
    promptHash: string;
  }> {
    return planLifecycle.proposePlan(this, input);
  }

  async planNewTasks(limit = 10): Promise<number> {
    return planLifecycle.planNewTasks(this, limit);
  }

  /** Applies the agent's planning reply: a validated draft, or a recorded failure. */

  startCampaign(input: Parameters<typeof campaignLifecycle.startCampaign>[1]): CampaignRow {
    return campaignLifecycle.startCampaign(this, input);
  }

  async advanceCampaigns(): Promise<number> {
    return campaignLifecycle.advanceCampaigns(this);
  }

  /** The first message a new seat receives: the rendered briefing. */
  renderSeatSeed(planId: string): { title: string; message: string } | null {
    const briefing = planLifecycle.briefingInput(this, planId);
    if (!briefing) return null;
    return {
      title: `Contract: ${briefing.contractKey ?? briefing.title}`,
      message: planLifecycle.renderBriefing(briefing),
    };
  }

  /** Admits the ready frontier of every active graph campaign. */
  async advancePlanGraph(): Promise<number> {
    const advances = await planLifecycle.advancePlanGraph(this);
    return advances.reduce((total, advance) => total + advance.admittedPlanIds.length, 0);
  }

  /** Gives the planner the goal, what is finished, and how to stop. */

  stopCampaign(campaignId: string, reason = "stopped by user"): CampaignRow {
    return campaignLifecycle.stopCampaign(this, campaignId, reason);
  }

  listCampaigns(status?: CampaignStatus): CampaignRow[] {
    return campaignLifecycle.listCampaignLifecycle(this, status);
  }

  requestApproval(input: Parameters<typeof approvalFlow.requestApproval>[1]): ApprovalRow {
    return approvalFlow.requestApproval(this, input);
  }

  async notifyApproval(approvalId: string): Promise<void> {
    return approvalFlow.notifyApproval(this, approvalId);
  }

  deliverWriteBack(planId: string, taskId: string): Promise<void> {
    return planLifecycle.deliverWriteBack(this, planId, taskId);
  }

  // ------------------------------------------------------------- workspaces

  registerWorkspace(input: { name: string; rootPath: string; policy?: unknown }): ReturnType<typeof getWorkspace> {
    return sessionAttachment.registerWorkspace(this, input);
  }

  ensureSession(input: Parameters<typeof sessionAttachment.ensureSession>[1]): SessionRow {
    return sessionAttachment.ensureSession(this, input);
  }

  setMode(sessionId: string, mode: SessionMode): SessionRow {
    return sessionAttachment.setMode(this, sessionId, mode);
  }

  // ------------------------------------------------------- classification

  classifyRequest(
    request: string,
    options: { mode?: SessionMode | undefined; autoAccept?: boolean | undefined } = {},
  ): Classification {
    return sessionAttachment.classifyRequest(this, request, options);
  }

  requestAttachment(sessionId: string, request: string): sessionAttachment.AttachmentResult {
    return sessionAttachment.requestAttachment(this, sessionId, request);
  }

  attachSession(sessionId: string, actor: string): void {
    sessionAttachment.attachSession(this, sessionId, actor);
  }

  detachSession(sessionId: string, actor: string): void {
    sessionAttachment.detachSession(this, sessionId, actor);
  }

  promote(sessionId: string, request: string, actor: string): Classification {
    return sessionAttachment.promote(this, sessionId, request, actor);
  }

  issueApprovalToken(input: Parameters<typeof approvalFlow.issueApprovalToken>[1]): {
    approval: ApprovalRow;
    token: string;
  } {
    return approvalFlow.issueApprovalToken(this, input);
  }

  consumeApprovalToken(token: string, kinds: string[]): ApprovalRow {
    return approvalFlow.consumeToken(this, token, kinds);
  }

  override requireDestructiveToken(
    token: string | undefined,
    kinds: string[],
    request: { planId?: string | null; stepId?: string | null; sessionId?: string | null; payload: unknown },
  ): ApprovalRow {
    return approvalFlow.requireDestructive(this, token, kinds, request);
  }

  updatePlan(
    planId: string,
    input: { title?: string | undefined; goal?: string | undefined; steps: StepInput[]; reason?: string | undefined },
    actor: string,
  ): PlanRow {
    return planLifecycle.updatePlan(this, planId, input, actor);
  }

  async decide(
    approvalId: string,
    decision: "approved" | "denied",
    decidedBy: string,
    reason?: string,
  ): Promise<ApprovalRow & { token?: string }> {
    return planLifecycle.decide(this, approvalId, decision, decidedBy, reason);
  }

  // ----------------------------------------------------------------- plans

  createPlan(input: Parameters<typeof planLifecycle.createPlan>[1]): PlanRow {
    return planLifecycle.createPlan(this, input);
  }

  submitPlan(planId: string): { plan: PlanRow; approval: ApprovalRow | null } {
    return planLifecycle.submitPlan(this, planId);
  }

  approvePlan(planId: string, decidedBy: string, reason?: string): Promise<ApprovalRow> {
    return planLifecycle.approvePlan(this, planId, decidedBy, reason);
  }

  abandonPlan(planId: string, reason?: string): PlanRow {
    return planLifecycle.abandonPlan(this, planId, reason);
  }

  pausePlan(planId: string): PlanRow {
    return planLifecycle.pausePlan(this, planId);
  }

  resumePlan(planId: string): PlanRow {
    return planLifecycle.resumePlan(this, planId);
  }

  cancelPlan(planId: string, reason?: string): PlanRow {
    return planLifecycle.cancelPlan(this, planId, reason);
  }

  unblockStep(stepId: string): StepRow {
    return planLifecycle.unblockStep(this, stepId);
  }

  // ----------------------------------------------------------------- events

  ingestRuntimeEvent(event: RuntimeEvent, now = this.now): boolean {
    return eventLifecycle.ingestRuntimeEvent(this.db, event, now);
  }

  override ingestIntegrationEvent(event: NormalizedEvent, now = this.now): boolean {
    return eventLifecycle.ingestIntegrationEvent(this.db, event, now);
  }

  async processOutbox(limit = this.config.tuning.outboxBatch): Promise<number> {
    return eventLifecycle.processOutbox(this, limit);
  }

  async pollRuntime(): Promise<RuntimeEvent[]> {
    return pollRuntime(this.db, this.runtime);
  }

  startEventStream(): void {
    this.eventStream.start();
  }

  stopEventStream(): void {
    this.eventStream.stop();
  }

  get streaming(): boolean {
    return this.eventStream.streaming;
  }
}
