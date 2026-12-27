export interface StepCommitInput {
  readonly planId: string;
  readonly stepId: string;
  readonly stepKey: string;
  readonly title: string;
  readonly attempt: number;
  readonly evidenceHash: string;
  readonly acceptance: string;
}
