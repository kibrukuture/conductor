export type FactScope = "node" | "cohort" | "tree" | "global";

export interface Fact {
  readonly id: string;
  readonly author: string;
  readonly scope: FactScope;
  readonly subject: string;
  readonly claim: string;
  readonly evidence: readonly unknown[];
  readonly confidence: number;
  readonly version: number;
  readonly supersedes: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}
