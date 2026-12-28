import type { Arguments } from "#src/app/arguments.ts";
import type { Output } from "#src/app/output.ts";
import { projectRoot } from "#src/app/project-root.ts";
import { formatFindings, proveTests, workCommit } from "#src/capabilities/enforcement/index.ts";
import { ConductorError } from "#src/shared/core.ts";

const DEFAULT_LIMIT = 60;

/** `conduct prove`: breaks the code on purpose and shows what no test notices. */
export async function runProveCommand({ places, options }: Arguments, output: Output): Promise<number> {
  const limit = options.limit === undefined ? DEFAULT_LIMIT : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1)
    throw new ConductorError("invalid_input", "--limit is a whole number above 0");
  const root = projectRoot(places[0] ?? ".");
  const ref = options.work ? workCommit(root) : (options.ref ?? "HEAD");
  const base = options.base ?? (options.work ? "HEAD" : null);
  const proof = await proveTests(root, { ref, base, limit });
  if (options.json) {
    output.line(JSON.stringify(proof, null, 2));
    return proof.findings.length === 0 ? 0 : 1;
  }
  output.line(`Broke the code in ${proof.triedCount} places. The tests noticed ${proof.noticedCount} of them.`);
  if (proof.skippedCount > 0) output.line(`${proof.skippedCount} more places were left out; --limit tries more.`);
  if (proof.findings.length > 0) output.line(formatFindings(proof.findings));
  if (proof.untestedFiles.length > 0) output.line(`No test reaches: ${proof.untestedFiles.join(", ")}`);
  return proof.findings.length === 0 ? 0 : 1;
}
