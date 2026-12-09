/**
 * The facts a plan must produce before the Steward may hand off. The predicate
 * reads these through a read-only port so it can be unit tested without git or
 * GitHub, and so no caller can make it write.
 */

export interface LandedOpenPullRequest {
  readonly number: number;
  readonly url: string;
  readonly headSha: string;
}

export interface LandedMergedPullRequest {
  readonly commit: string;
  readonly head: string;
  readonly number: number;
  readonly url: string;
}

/** The read-only surface the landed predicate needs from the workspace. */
export interface LandedPorts {
  localBranchExists(branch: string): boolean;
  originBranchExists(branch: string): boolean;
  isAncestor(commit: string, base: string): boolean;
  findOpenPr(branch: string): Promise<LandedOpenPullRequest | null>;
  findMergedPr(branch: string): Promise<LandedMergedPullRequest | null>;
}

/**
 * A landed plan has every finish fact and no open work. `missing` names each
 * absent fact in a stable order; it is empty only when `landed` is true.
 */
export interface LandedResult {
  readonly landed: boolean;
  readonly missing: readonly string[];
}
