import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { ConductorError } from "#src/shared/core.ts";
import { gitText } from "#src/shared/git.ts";

/** The top folder of the project a path lies in. */
export function projectRoot(path: string): string {
  const topLevel = gitText(resolve(path), ["rev-parse", "--show-toplevel"]);
  if (topLevel === null) throw new ConductorError("invalid_input", `${resolve(path)} is in no git repository`);
  return realpathSync(topLevel);
}
