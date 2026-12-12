import type { Classification } from "#src/agent/classifier.ts";
import * as approvalFlow from "#src/capabilities/approvals/index.ts";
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
import { runtimeFailureKindIn } from "#src/runtime/runtime-failure.ts";
import { assertOutsideWorkspace } from "#src/shared/state-dir.ts";

export abstract class ServicePlans extends ServiceModels {
  abstract readonly notifiers: Notifier[];
  abstract readonly handlers: Record<string, (event: EventRow, now: number) => void>;
  abstract readonly eventStream: EventStream;
  async proposePlan(input: Parameters<typeof planLifecycle.proposePlan>[1]): Promise<{
    requestId: string;
    promptHash: string;
  }> {
    return planLifecycle.proposePlan(this, input);
  }

  async planNewTasks(limit = 10): Promise<number> {
    return planLifecycle.planNewTasks(this, limit);
  }

  async planIdeaTasks(): Promise<number> {
    return planLifecycle.planIdeaTasks(this);
  }

  /** Applies the agent's planning reply: a validated draft, or a recorded failure. */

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
    // A workspace that holds Conductor's own database would hand that database
    // to the agent working in it. Checked on every call, not only for new rows.
    assertOutsideWorkspace(input.rootPath, this.db.filename, "Conductor's database");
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

  setPlanPriority(planId: string, priority: number, reason: string | null = null): PlanRow {
    return planLifecycle.setPlanPriority(this, planId, priority, reason);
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

  ingestRuntimeEvent(event: RuntimeEvent, now = this.now()): boolean {
    if (runtimeFailureKindIn(event.payload) === null) {
      sessionAttachment.noteRuntimeWorks(this, event.source, now, `event ${event.type}`);
    }
    return eventLifecycle.ingestRuntimeEvent(this.db, event, now);
  }

  override ingestIntegrationEvent(event: NormalizedEvent, now = this.now()): boolean {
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

  streaming(): boolean {
    return this.eventStream.streaming();
  }
}
