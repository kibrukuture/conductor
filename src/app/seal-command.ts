import type { Arguments } from "#src/app/arguments.ts";
import type { Output } from "#src/app/output.ts";
import { projectRoot } from "#src/app/project-root.ts";
import { sealProof } from "#src/capabilities/proofs/index.ts";
import { ConductorError } from "#src/shared/core.ts";

/** `conduct seal <name> [folder]`: hides some cases of a proof from whoever mends the code. */
export async function runSealCommand({ places }: Arguments, output: Output): Promise<number> {
  const [name, folder = "."] = places;
  if (!name) throw new ConductorError("invalid_input", "which proof? `conduct seal <name>` closes proofs/<name>.json");
  const count = await sealProof(projectRoot(folder), name);
  output.line(
    `${count} cases of ${name} are sealed. Commit proofs/${name}.json, proofs/${name}.sealed and proofs/seal.pub.`,
  );
  return 0;
}
