/**
 * Real browser and CUA tests are proof, not suite. They run only when the
 * on-demand proof command sets the opt-in; plain `bun test` skips them.
 */
export function browserProofSkipReason(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  if (env["CONDUCTOR_BROWSER_PROOF"] === "1") return null;
  return "the real browser and CUA proof is on demand: set CONDUCTOR_BROWSER_PROOF=1 or run bun run proof:browser";
}
