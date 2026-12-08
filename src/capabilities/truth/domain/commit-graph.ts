export interface StepCommitInput {
  readonly planId: string;
  readonly stepId: string;
  readonly stepKey: string;
  readonly title: string;
  readonly attempt: number;
  readonly evidenceHash: string;
  readonly acceptance: string;
}

export interface CommitRecord {
  readonly sha: string;
  readonly message: string;
}

export interface HistoryIssue {
  readonly sha: string;
  readonly issue: string;
}
