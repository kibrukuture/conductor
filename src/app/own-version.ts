import { CHECKER_VERSION } from "#src/capabilities/enforcement/index.ts";
import { gitText } from "#src/shared/git.ts";

export interface OwnVersion {
  /** The commit this Conductor was made from. */
  readonly commit: string;
  readonly rules: string;
}

/** Put in when the binary is made; a copy that runs from its source asks git. */
export function ownVersion(): OwnVersion {
  const built = process.env["CONDUCTOR_BUILD_COMMIT"];
  return { commit: built ?? gitText(import.meta.dir, ["rev-parse", "HEAD"]) ?? "unknown", rules: CHECKER_VERSION };
}
